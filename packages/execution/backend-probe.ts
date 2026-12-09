import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { parseCliVersion } from "./codex-protocol.ts";
import {
  DEEPSEEK_OFFICIAL_BASE_URL,
  OPENAI_OFFICIAL_BASE_URL,
  type ModelApiBackendId,
} from "./model-api-codecs.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

export interface BaseUrlValidationResult {
  ok: boolean;
  value: string | null;
  reason?: string;
}

export interface ModelApiProbeOptions {
  backendId: ModelApiBackendId;
  apiKey: string | null;
  baseUrl?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ModelApiProbeResult {
  ok: boolean;
  status: "ready" | "unconfigured" | "auth_error" | "error";
  httpStatus?: number;
  latencyMs: number;
  modelsCount?: number;
  sampleModels?: string[];
  reason?: string;
}

export function maskApiKey(key: string | null | undefined): string | null {
  if (typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) {
    return "***";
  }
  const suffix = trimmed.slice(-4);
  if (trimmed.startsWith("sk-")) {
    return `sk-***${suffix}`;
  }
  return `${trimmed.slice(0, 3)}***${suffix}`;
}

export function validateBaseUrl(raw: string | null | undefined): BaseUrlValidationResult {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, value: null, reason: "Base URL 必须是字符串或空值" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, value: null, reason: "Base URL 格式无效" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, value: null, reason: `Base URL 不支持协议 '${parsed.protocol}'，仅允许 http:// 或 https://` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, value: null, reason: "Base URL 不能包含内嵌用户名或密码" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, value: null, reason: "Base URL 不能包含查询参数或锚点" };
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  return {
    ok: true,
    value: `${parsed.origin}${trimmedPath}`,
  };
}

export function redactSecretText(raw: string, apiKey?: string | null): string {
  let out = raw;
  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (trimmedKey) {
    out = out.split(trimmedKey).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gi, "sk-[REDACTED]");
  return out.slice(0, 300).trim();
}

export function resolveProbeModelsUrl(backendId: ModelApiBackendId, baseUrl?: string | null): string {
  const defaultBase = backendId === "openai-api" ? OPENAI_OFFICIAL_BASE_URL : DEEPSEEK_OFFICIAL_BASE_URL;
  const validated = validateBaseUrl(baseUrl);
  if (!validated.ok) {
    throw new Error(validated.reason ?? "Base URL 无效");
  }
  const effectiveBase = validated.value ?? defaultBase.replace(/\/+$/, "");
  const parsed = new URL(effectiveBase);
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  if (trimmedPath.endsWith("/v1")) {
    return `${parsed.origin}${trimmedPath}/models`;
  }
  return `${parsed.origin}${trimmedPath}/v1/models`;
}

function extractModelIdsFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const list = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : null;
  if (!list) return [];
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      ids.push(item.trim());
    } else if (item && typeof item === "object") {
      const id = (item as Record<string, unknown>).id;
      if (typeof id === "string" && id.trim()) {
        ids.push(id.trim());
      }
    }
  }
  return ids;
}

function extractErrorDetailFromText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      const errObj = parsed.error;
      if (errObj && typeof errObj === "object" && typeof (errObj as Record<string, unknown>).message === "string") {
        return (errObj as Record<string, unknown>).message as string;
      }
      if (typeof parsed.message === "string") {
        return parsed.message;
      }
      if (typeof parsed.error === "string") {
        return parsed.error;
      }
    }
  } catch {
    // not JSON, use raw text
  }
  return trimmed;
}

export async function probeModelApiBackend(options: ModelApiProbeOptions): Promise<ModelApiProbeResult> {
  const trimmedKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
  if (!trimmedKey) {
    return {
      ok: false,
      status: "unconfigured",
      latencyMs: 0,
      reason: "未配置 API Key",
    };
  }

  const baseCheck = validateBaseUrl(options.baseUrl);
  if (!baseCheck.ok) {
    return {
      ok: false,
      status: "error",
      latencyMs: 0,
      reason: baseCheck.reason ?? "Base URL 无效",
    };
  }

  let modelsUrl: string;
  try {
    modelsUrl = resolveProbeModelsUrl(options.backendId, baseCheck.value);
  } catch (err) {
    return {
      ok: false,
      status: "error",
      latencyMs: 0,
      reason: redactSecretText(err instanceof Error ? err.message : String(err), trimmedKey),
    };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_PROBE_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  const startedAt = Date.now();
  try {
    const response = await fetchFn(modelsUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${trimmedKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const bodyText = await response.text().catch(() => "");

    if (response.ok) {
      let modelIds: string[] = [];
      try {
        const parsed = JSON.parse(bodyText) as unknown;
        modelIds = extractModelIdsFromPayload(parsed);
      } catch {
        // 2xx with non-JSON body still confirms endpoint reachability + auth
      }
      return {
        ok: true,
        status: "ready",
        httpStatus: response.status,
        latencyMs,
        modelsCount: modelIds.length,
        sampleModels: modelIds.slice(0, 8),
      };
    }

    const detail = redactSecretText(extractErrorDetailFromText(bodyText), trimmedKey);
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: "auth_error",
        httpStatus: response.status,
        latencyMs,
        reason: detail ? `鉴权失败 (HTTP ${response.status})：${detail}` : `鉴权失败 (HTTP ${response.status})`,
      };
    }

    return {
      ok: false,
      status: "error",
      httpStatus: response.status,
      latencyMs,
      reason: detail ? `请求失败 (HTTP ${response.status})：${detail}` : `请求失败 (HTTP ${response.status})`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (timedOut) {
      return {
        ok: false,
        status: "error",
        latencyMs,
        reason: `连接超时（>${timeoutMs}ms）`,
      };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: "error",
      latencyMs,
      reason: redactSecretText(rawMsg, trimmedKey) || "网络请求失败",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverCodexExecutableOnPath(): Promise<{ executable: string; version: string | null } | null> {
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(cmd, ["codex"], {
      windowsHide: true,
      timeout: 3_000,
      encoding: "utf8",
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && isAbsolute(line) && existsSync(line));
    if (candidates.length === 0) return null;
    const preferred =
      process.platform === "win32"
        ? (candidates.find((c) => /\.(exe|cmd|bat)$/i.test(c)) ?? candidates[0])
        : candidates[0];
    let version: string | null = null;
    try {
      const verRes = await execFileAsync(preferred, ["--version"], {
        windowsHide: true,
        timeout: 3_000,
        encoding: "utf8",
      });
      version = parseCliVersion(verRes.stdout || verRes.stderr || "");
    } catch {
      version = null;
    }
    return { executable: preferred, version };
  } catch {
    return null;
  }
}
