import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import { maskApiKey, validateBaseUrl } from "./backend-probe.ts";
import { resolveModelApiBaseUrl, resolveModelApiKey } from "./model-api-backend.ts";
import { DEEPSEEK_OFFICIAL_BASE_URL, OPENAI_OFFICIAL_BASE_URL } from "./model-api-codecs.ts";
import { DEEPSEEK_API_DEFAULT_MODEL, OPENAI_API_DEFAULT_MODEL } from "./role-backends.ts";

export type NotificationChannelType = "ntfy" | "feishu" | "wecom" | "webhook";
export type SupervisorAiBackend = "deepseek-api" | "openai-api";
export type SupervisorPriority = "urgent" | "normal" | "low";
export type SupervisorEventKind = "approval_required" | "run_failed" | "round_verified" | "test";

export interface SupervisorTriggersConfig {
  approvalRequired: boolean;
  runFailed: boolean;
  roundVerified: boolean;
}

export interface SupervisorAiTriageConfig {
  enabled: boolean;
  backend: SupervisorAiBackend;
  apiKey?: string | null;
  baseUrl?: string | null;
  model?: string | null;
  maxDailyCalls: number;
}

export interface PublicSupervisorAiTriageConfig {
  enabled: boolean;
  backend: SupervisorAiBackend;
  apiKeyConfigured: boolean;
  maskedApiKey: string | null;
  baseUrl: string | null;
  model: string | null;
  maxDailyCalls: number;
}

export interface SupervisorChannelConfig {
  type: NotificationChannelType;
  url: string;
  token?: string | null;
}

export interface SupervisorConfig {
  enabled: boolean;
  triggers: SupervisorTriggersConfig;
  aiTriage: SupervisorAiTriageConfig;
  cooldownSeconds: number;
  channel: SupervisorChannelConfig;
}

export interface PublicSupervisorChannelConfig {
  type: NotificationChannelType;
  url: string;
  tokenConfigured: boolean;
  maskedToken: string | null;
}

export interface PublicSupervisorConfig {
  enabled: boolean;
  triggers: SupervisorTriggersConfig;
  aiTriage: PublicSupervisorAiTriageConfig;
  cooldownSeconds: number;
  channel: PublicSupervisorChannelConfig;
}

export interface SupervisorEvent {
  id: string;
  kind: SupervisorEventKind;
  fingerprint: string;
  title: string;
  detail: string;
  createdAt: string;
}

export interface SupervisorDeliveryRecord {
  id: string;
  eventKind: SupervisorEventKind;
  title: string;
  summary: string;
  priority: SupervisorPriority;
  aiTriaged: boolean;
  suppressed: boolean;
  delivered: boolean;
  channelType: NotificationChannelType;
  error?: string;
  timestamp: string;
}

export interface PushNotificationPayload {
  title: string;
  summary: string;
  priority: SupervisorPriority;
  eventKind: SupervisorEventKind;
  clickUrl?: string | null;
  suggestedAction?: string | null;
  timestamp?: string;
}

export interface PushNotificationResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface AiTriageResult {
  notify: boolean;
  priority: SupervisorPriority;
  title: string;
  summary: string;
  suggestedAction: string;
}

export interface AiTriageOptions {
  backend: SupervisorAiBackend;
  model?: string | null;
  apiKey?: string | null;
  baseUrl?: string | null;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ProjectSupervisorOptions {
  dataRoot?: string | null;
  fetchImpl?: typeof fetch;
  getStore?: () => WorkspaceStore | null;
  getClickUrl?: () => string | null;
  resolveAiCredentials?: (backend: SupervisorAiBackend) => {
    apiKey?: string | null;
    baseUrl?: string | null;
  };
  pollIntervalMs?: number;
  now?: () => number;
}

export interface SupervisorSnapshot {
  config: PublicSupervisorConfig;
  stats: {
    dailyAiCalls: number;
    lastCheckedAt: string | null;
  };
  recentDeliveries: SupervisorDeliveryRecord[];
}

export const DEFAULT_SUPERVISOR_COOLDOWN_SECONDS = 300;
export const DEFAULT_SUPERVISOR_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_SUPERVISOR_MAX_DAILY_AI_CALLS = 50;
const MAX_RECENT_DELIVERIES = 50;
const PUSH_TIMEOUT_MS = 8_000;
const AI_TRIAGE_TIMEOUT_MS = 10_000;
const SUPERVISOR_CONFIG_FILENAME = "supervisor-config.json";

const VALID_CHANNEL_TYPES = new Set<NotificationChannelType>(["ntfy", "feishu", "wecom", "webhook"]);
const VALID_AI_BACKENDS = new Set<SupervisorAiBackend>(["deepseek-api", "openai-api"]);
const VALID_PRIORITIES = new Set<SupervisorPriority>(["urgent", "normal", "low"]);

export function createDefaultSupervisorConfig(): SupervisorConfig {
  return {
    enabled: false,
    triggers: {
      approvalRequired: true,
      runFailed: true,
      roundVerified: true,
    },
    aiTriage: {
      enabled: false,
      backend: "deepseek-api",
      apiKey: null,
      baseUrl: null,
      model: null,
      maxDailyCalls: DEFAULT_SUPERVISOR_MAX_DAILY_AI_CALLS,
    },
    cooldownSeconds: DEFAULT_SUPERVISOR_COOLDOWN_SECONDS,
    channel: {
      type: "ntfy",
      url: "",
      token: null,
    },
  };
}

export function maskChannelToken(token?: string | null): string | null {
  if (typeof token !== "string") return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) return "****";
  return `****${trimmed.slice(-4)}`;
}

export function redactTokenFromText(raw: string, token?: string | null): string {
  let out = raw.slice(0, 512);
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (trimmed) {
    out = out.split(trimmed).join("[REDACTED]");
  }
  return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
}

export function validateNotificationChannelUrl(rawUrl: string): URL {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    throw new Error("通知通道 URL 不能为空");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("通知通道 URL 格式无效");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("通知通道 URL 仅支持 http:// 或 https://");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("通知通道 URL 不允许包含嵌入式用户名或密码");
  }
  return parsed;
}

function isAsciiHeaderSafe(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function sanitizeOptionalClickUrl(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    const normalized = parsed.toString();
    return isAsciiHeaderSafe(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function priorityToNtfyHeader(priority: SupervisorPriority): string {
  switch (priority) {
    case "urgent":
      return "5";
    case "low":
      return "2";
    default:
      return "3";
  }
}

function formatPriorityLabel(priority: SupervisorPriority): string {
  switch (priority) {
    case "urgent":
      return "紧急";
    case "low":
      return "低";
    default:
      return "普通";
  }
}

export async function sendPushNotification(
  channel: SupervisorChannelConfig,
  payload: PushNotificationPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<PushNotificationResult> {
  let targetUrl: URL;
  try {
    targetUrl = validateNotificationChannelUrl(channel.url);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "通知通道 URL 无效",
    };
  }

  const token = typeof channel.token === "string" && channel.token.trim() ? channel.token.trim() : null;
  const clickUrl = sanitizeOptionalClickUrl(payload.clickUrl);
  const timestamp = payload.timestamp ?? new Date().toISOString();

  const headers: Record<string, string> = {};
  let body: string;

  if (channel.type === "ntfy") {
    // Keep all ntfy HTTP headers strictly ASCII so Node fetch never throws ByteString errors on UTF-8/Chinese text.
    headers["Content-Type"] = "text/plain; charset=utf-8";
    headers["Title"] = "Personal AI Organization";
    headers["X-Priority"] = priorityToNtfyHeader(payload.priority);
    if (clickUrl) {
      headers["Click"] = clickUrl;
    }
    if (token && isAsciiHeaderSafe(token)) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const lines = [payload.title, payload.summary];
    if (payload.suggestedAction?.trim()) {
      lines.push(`建议：${payload.suggestedAction.trim()}`);
    }
    body = lines.filter((line) => line.trim().length > 0).join("\n");
  } else if (channel.type === "feishu") {
    headers["Content-Type"] = "application/json; charset=utf-8";
    const lines = [`[${formatPriorityLabel(payload.priority)}] ${payload.title}`, payload.summary];
    if (payload.suggestedAction?.trim()) {
      lines.push(`建议：${payload.suggestedAction.trim()}`);
    }
    if (clickUrl) {
      lines.push(`工作台：${clickUrl}`);
    }
    body = JSON.stringify({
      msg_type: "text",
      content: {
        text: lines.join("\n"),
      },
    });
  } else if (channel.type === "wecom") {
    headers["Content-Type"] = "application/json; charset=utf-8";
    const lines = [`**${payload.title}**`, `> 优先级：${formatPriorityLabel(payload.priority)}`, payload.summary];
    if (payload.suggestedAction?.trim()) {
      lines.push(`> 建议：${payload.suggestedAction.trim()}`);
    }
    if (clickUrl) {
      lines.push(`[打开工作台](${clickUrl})`);
    }
    body = JSON.stringify({
      msgtype: "markdown",
      markdown: {
        content: lines.join("\n"),
      },
    });
  } else {
    headers["Content-Type"] = "application/json; charset=utf-8";
    if (token && isAsciiHeaderSafe(token)) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    body = JSON.stringify({
      title: payload.title,
      summary: payload.summary,
      priority: payload.priority,
      eventKind: payload.eventKind,
      clickUrl,
      ...(payload.suggestedAction?.trim() ? { suggestedAction: payload.suggestedAction.trim() } : {}),
      timestamp,
    });
  }

  try {
    const response = await fetchImpl(targetUrl.toString(), {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const detail = text.trim() ? `: ${redactTokenFromText(text.trim(), token)}` : "";
      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status}${detail}`,
      };
    }
    return { ok: true, status: response.status };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: redactTokenFromText(rawMsg || "推送请求失败", token),
    };
  }
}

function resolveTriageEndpoint(backend: SupervisorAiBackend, baseUrl?: string | null): string {
  const defaultBase =
    backend === "openai-api" ? OPENAI_OFFICIAL_BASE_URL : `${DEEPSEEK_OFFICIAL_BASE_URL}/v1`;
  const rawBase = (baseUrl ?? "").trim() || defaultBase;
  const parsed = new URL(rawBase);
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  if (backend === "deepseek-api") {
    if (trimmedPath.endsWith("/chat/completions")) {
      return `${parsed.origin}${trimmedPath}`;
    }
    const prefix = trimmedPath.endsWith("/v1") ? trimmedPath : `${trimmedPath}/v1`;
    return `${parsed.origin}${prefix}/chat/completions`;
  }
  if (trimmedPath.endsWith("/chat/completions") || trimmedPath.endsWith("/responses")) {
    return `${parsed.origin}${trimmedPath}`;
  }
  const prefix = trimmedPath.endsWith("/v1") ? trimmedPath : `${trimmedPath}/v1`;
  return `${parsed.origin}${prefix}/chat/completions`;
}

function extractTextFromAiPayload(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (Array.isArray(record.choices) && record.choices.length > 0) {
    const first = record.choices[0] as Record<string, unknown> | undefined;
    const message = first?.message as Record<string, unknown> | undefined;
    if (typeof message?.content === "string" && message.content.trim()) {
      return message.content.trim();
    }
  }
  if (typeof record.output_text === "string" && record.output_text.trim()) {
    return record.output_text.trim();
  }
  if (Array.isArray(record.output)) {
    const parts: string[] = [];
    for (const item of record.output) {
      if (!item || typeof item !== "object") continue;
      const itemRec = item as Record<string, unknown>;
      if (Array.isArray(itemRec.content)) {
        for (const contentItem of itemRec.content) {
          if (contentItem && typeof contentItem === "object") {
            const c = contentItem as Record<string, unknown>;
            if (typeof c.text === "string" && c.text.trim()) {
              parts.push(c.text.trim());
            }
          }
        }
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return null;
}

function parseTriageJson(text: string): AiTriageResult | null {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace < 0 || lastBrace <= firstBrace) return null;
    try {
      parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.notify !== "boolean") return null;
  const priority =
    typeof obj.priority === "string" && VALID_PRIORITIES.has(obj.priority as SupervisorPriority)
      ? (obj.priority as SupervisorPriority)
      : "normal";
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  const suggestedAction = typeof obj.suggestedAction === "string" ? obj.suggestedAction.trim() : "";
  if (obj.notify && (!title || !summary)) return null;
  return {
    notify: obj.notify,
    priority,
    title: title || "项目值守提醒",
    summary: summary || "",
    suggestedAction,
  };
}

export async function runAiTriage(
  event: SupervisorEvent,
  options: AiTriageOptions,
): Promise<AiTriageResult | null> {
  const apiKey = resolveModelApiKey(options.backend, { apiKey: options.apiKey, env: options.env });
  if (!apiKey) return null;

  let endpoint: string;
  try {
    const resolvedBaseUrl = resolveModelApiBaseUrl(options.backend, {
      baseUrl: options.baseUrl,
      env: options.env,
    });
    endpoint = resolveTriageEndpoint(options.backend, resolvedBaseUrl);
  } catch {
    return null;
  }

  const model =
    (typeof options.model === "string" && options.model.trim()) ||
    (options.backend === "openai-api" ? OPENAI_API_DEFAULT_MODEL : DEEPSEEK_API_DEFAULT_MODEL);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? AI_TRIAGE_TIMEOUT_MS;

  const systemPrompt = [
    "你是 Personal AI Organization 的项目值守助手。",
    "请判断以下项目事件是否需要推送给用户手机，并输出严格 JSON（不要输出其他文字或 Markdown）：",
    '{"notify": boolean, "priority": "urgent"|"normal"|"low", "title": string, "summary": string, "suggestedAction": string}',
    "规则：待审批与阻断性失败通常 notify=true 且 priority=urgent；重复或无关紧要的噪音可 notify=false；标题简短，摘要控制在 80 字以内。",
  ].join("\n");

  const userPrompt = JSON.stringify({
    kind: event.kind,
    title: event.title,
    detail: event.detail,
    createdAt: event.createdAt,
  });

  const isResponsesEndpoint = endpoint.endsWith("/responses");
  const requestBody = isResponsesEndpoint
    ? {
        model,
        input: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_output_tokens: 300,
        store: false,
      }
    : {
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: 0.1,
        max_tokens: 300,
      };

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const jsonPayload = (await response.json()) as unknown;
    const text = extractTextFromAiPayload(jsonPayload);
    if (!text) return null;
    return parseTriageJson(text);
  } catch {
    return null;
  }
}

function defaultPriorityForEvent(kind: SupervisorEventKind): SupervisorPriority {
  switch (kind) {
    case "approval_required":
    case "run_failed":
      return "urgent";
    case "round_verified":
      return "normal";
    default:
      return "low";
  }
}

function defaultSuggestedActionForEvent(kind: SupervisorEventKind): string {
  switch (kind) {
    case "approval_required":
      return "请在工作台查看并审批待处理操作";
    case "run_failed":
      return "请检查失败原因并决定是否重试";
    case "round_verified":
      return "验收已通过，可前往工作台确认合并";
    default:
      return "";
  }
}

function hasTable(store: WorkspaceStore, tableName: string): boolean {
  try {
    const row = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { name?: string } | undefined;
    return row?.name === tableName;
  } catch {
    return false;
  }
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function normalizeSupervisorConfigPatch(
  current: SupervisorConfig,
  patch: unknown,
): SupervisorConfig {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("配置内容必须是 JSON 对象");
  }
  const input = patch as Record<string, unknown>;
  const next: SupervisorConfig = {
    enabled: typeof input.enabled === "boolean" ? input.enabled : current.enabled,
    triggers: { ...current.triggers },
    aiTriage: { ...current.aiTriage },
    cooldownSeconds: current.cooldownSeconds,
    channel: { ...current.channel },
  };

  if (input.triggers !== undefined) {
    if (!input.triggers || typeof input.triggers !== "object" || Array.isArray(input.triggers)) {
      throw new Error("triggers 必须是对象");
    }
    const t = input.triggers as Record<string, unknown>;
    if (typeof t.approvalRequired === "boolean") next.triggers.approvalRequired = t.approvalRequired;
    if (typeof t.runFailed === "boolean") next.triggers.runFailed = t.runFailed;
    if (typeof t.roundVerified === "boolean") next.triggers.roundVerified = t.roundVerified;
  }

  if (input.aiTriage !== undefined) {
    if (!input.aiTriage || typeof input.aiTriage !== "object" || Array.isArray(input.aiTriage)) {
      throw new Error("aiTriage 必须是对象");
    }
    const ai = input.aiTriage as Record<string, unknown>;
    if (typeof ai.enabled === "boolean") next.aiTriage.enabled = ai.enabled;
    if (ai.backend !== undefined) {
      if (typeof ai.backend !== "string" || !VALID_AI_BACKENDS.has(ai.backend as SupervisorAiBackend)) {
        throw new Error("aiTriage.backend 必须是 deepseek-api 或 openai-api");
      }
      next.aiTriage.backend = ai.backend as SupervisorAiBackend;
    }
    if ("apiKey" in ai) {
      if (ai.apiKey === null || ai.apiKey === "") {
        next.aiTriage.apiKey = null;
      } else if (typeof ai.apiKey === "string") {
        next.aiTriage.apiKey = ai.apiKey.trim() || null;
      } else if (ai.apiKey !== undefined) {
        throw new Error("aiTriage.apiKey 必须是字符串或 null");
      }
    }
    if (ai.baseUrl !== undefined) {
      const baseCheck = validateBaseUrl(ai.baseUrl as string | null | undefined);
      if (!baseCheck.ok) {
        throw new Error(baseCheck.reason ?? "aiTriage.baseUrl 格式无效");
      }
      next.aiTriage.baseUrl = baseCheck.value;
    }
    if (ai.model !== undefined) {
      if (ai.model === null) {
        next.aiTriage.model = null;
      } else if (typeof ai.model === "string") {
        next.aiTriage.model = ai.model.trim() || null;
      } else {
        throw new Error("aiTriage.model 必须是字符串或 null");
      }
    }
    if (ai.maxDailyCalls !== undefined) {
      if (
        typeof ai.maxDailyCalls !== "number" ||
        !Number.isInteger(ai.maxDailyCalls) ||
        ai.maxDailyCalls < 0 ||
        ai.maxDailyCalls > 10_000
      ) {
        throw new Error("aiTriage.maxDailyCalls 必须是 0 到 10000 之间的整数");
      }
      next.aiTriage.maxDailyCalls = ai.maxDailyCalls;
    }
  }

  if (input.cooldownSeconds !== undefined) {
    if (
      typeof input.cooldownSeconds !== "number" ||
      !Number.isInteger(input.cooldownSeconds) ||
      input.cooldownSeconds < 0 ||
      input.cooldownSeconds > 86_400
    ) {
      throw new Error("cooldownSeconds 必须是 0 到 86400 之间的整数");
    }
    next.cooldownSeconds = input.cooldownSeconds;
  }

  if (input.channel !== undefined) {
    if (!input.channel || typeof input.channel !== "object" || Array.isArray(input.channel)) {
      throw new Error("channel 必须是对象");
    }
    const ch = input.channel as Record<string, unknown>;
    if (ch.type !== undefined) {
      if (typeof ch.type !== "string" || !VALID_CHANNEL_TYPES.has(ch.type as NotificationChannelType)) {
        throw new Error("channel.type 必须是 ntfy / feishu / wecom / webhook");
      }
      next.channel.type = ch.type as NotificationChannelType;
    }
    if (ch.url !== undefined) {
      if (typeof ch.url !== "string") {
        throw new Error("channel.url 必须是字符串");
      }
      const trimmedUrl = ch.url.trim();
      if (trimmedUrl) {
        validateNotificationChannelUrl(trimmedUrl);
      }
      next.channel.url = trimmedUrl;
    }
    if ("token" in ch) {
      if (ch.token === null || ch.token === "") {
        next.channel.token = null;
      } else if (typeof ch.token === "string") {
        next.channel.token = ch.token.trim() || null;
      } else if (ch.token !== undefined) {
        throw new Error("channel.token 必须是字符串或 null");
      }
    }
  }

  if (next.enabled && !next.channel.url) {
    throw new Error("启用 AI 值守前请先填写通知通道 URL");
  }
  if (next.channel.url) {
    validateNotificationChannelUrl(next.channel.url);
  }

  return next;
}

export class ProjectSupervisor {
  private config: SupervisorConfig;
  private readonly dataRoot: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly getStore: () => WorkspaceStore | null;
  private readonly getClickUrl: () => string | null;
  private readonly resolveAiCredentials?: ProjectSupervisorOptions["resolveAiCredentials"];
  private readonly pollIntervalMs: number;
  private readonly now: () => number;

  private readonly cooldownByFingerprint = new Map<string, number>();
  private readonly recentDeliveries: SupervisorDeliveryRecord[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  private closed = false;
  private dailyAiCalls = 0;
  private dailyAiCallsDay: string;
  private lastCheckedAt: string | null = null;

  constructor(options: ProjectSupervisorOptions = {}) {
    const envRoot = process.env.PA_DESKTOP_DATA_ROOT?.trim() || null;
    this.dataRoot = options.dataRoot !== undefined ? (options.dataRoot?.trim() || null) : envRoot;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.getStore = options.getStore ?? (() => null);
    this.getClickUrl = options.getClickUrl ?? (() => null);
    this.resolveAiCredentials = options.resolveAiCredentials;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_SUPERVISOR_POLL_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
    this.dailyAiCallsDay = utcDayKey(this.now());
    this.config = this.loadConfigFromDisk();
    if (this.config.enabled) {
      this.startWatcher();
    }
  }

  private configPath(): string | null {
    if (!this.dataRoot) return null;
    return join(this.dataRoot, SUPERVISOR_CONFIG_FILENAME);
  }

  private loadConfigFromDisk(): SupervisorConfig {
    const filePath = this.configPath();
    if (!filePath || !existsSync(filePath)) {
      return createDefaultSupervisorConfig();
    }
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      return normalizeSupervisorConfigPatch(createDefaultSupervisorConfig(), raw);
    } catch {
      return createDefaultSupervisorConfig();
    }
  }

  private saveConfigToDisk(config: SupervisorConfig): void {
    const filePath = this.configPath();
    if (!filePath || !this.dataRoot) return;
    mkdirSync(this.dataRoot, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(config, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
  }

  private refreshDailyCounter(): void {
    const today = utcDayKey(this.now());
    if (today !== this.dailyAiCallsDay) {
      this.dailyAiCallsDay = today;
      this.dailyAiCalls = 0;
    }
  }

  private recordDelivery(record: SupervisorDeliveryRecord): void {
    this.recentDeliveries.unshift(record);
    if (this.recentDeliveries.length > MAX_RECENT_DELIVERIES) {
      this.recentDeliveries.length = MAX_RECENT_DELIVERIES;
    }
  }

  private startWatcher(): void {
    if (this.closed) return;
    this.stopWatcher();
    if (!this.config.enabled) return;
    this.timer = setInterval(() => {
      void this.checkNow().catch(() => undefined);
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  private stopWatcher(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getConfig(): SupervisorConfig {
    return {
      ...this.config,
      triggers: { ...this.config.triggers },
      aiTriage: { ...this.config.aiTriage },
      channel: { ...this.config.channel },
    };
  }

  getPublicConfig(): PublicSupervisorConfig {
    const token = this.config.channel.token;
    const aiApiKey = this.config.aiTriage.apiKey;
    return {
      enabled: this.config.enabled,
      triggers: { ...this.config.triggers },
      aiTriage: {
        enabled: this.config.aiTriage.enabled,
        backend: this.config.aiTriage.backend,
        apiKeyConfigured: Boolean(typeof aiApiKey === "string" && aiApiKey.trim()),
        maskedApiKey: maskApiKey(aiApiKey),
        baseUrl: this.config.aiTriage.baseUrl?.trim() || null,
        model: this.config.aiTriage.model?.trim() || null,
        maxDailyCalls: this.config.aiTriage.maxDailyCalls,
      },
      cooldownSeconds: this.config.cooldownSeconds,
      channel: {
        type: this.config.channel.type,
        url: this.config.channel.url,
        tokenConfigured: Boolean(typeof token === "string" && token.trim()),
        maskedToken: maskChannelToken(token),
      },
    };
  }

  getPublicSnapshot(): SupervisorSnapshot {
    this.refreshDailyCounter();
    return {
      config: this.getPublicConfig(),
      stats: {
        dailyAiCalls: this.dailyAiCalls,
        lastCheckedAt: this.lastCheckedAt,
      },
      recentDeliveries: this.recentDeliveries.map((item) => ({ ...item })),
    };
  }

  updateConfig(patch: unknown): SupervisorSnapshot {
    const next = normalizeSupervisorConfigPatch(this.config, patch);
    this.config = next;
    this.saveConfigToDisk(next);
    if (next.enabled) {
      this.startWatcher();
    } else {
      this.stopWatcher();
    }
    return this.getPublicSnapshot();
  }

  collectStoreEvents(store: WorkspaceStore): SupervisorEvent[] {
    const events: SupervisorEvent[] = [];
    const projectId = store.projectId;

    if (this.config.triggers.approvalRequired && hasTable(store, "agent_approvals")) {
      const rows = store.db
        .prepare(
          `SELECT id, role_id, kind, created_at
           FROM agent_approvals
           WHERE project_id = ? AND state = 'pending'
           ORDER BY created_at DESC LIMIT 10`,
        )
        .all(projectId) as Array<{ id: string; role_id: string; kind: string; created_at: string }>;
      for (const row of rows) {
        events.push({
          id: `approval:${row.id}`,
          kind: "approval_required",
          fingerprint: `approval_required:${projectId}:${row.id}`,
          title: "有新的操作等待审批",
          detail: `成员 ${row.role_id} 请求 ${row.kind} 权限审批 (${row.id.slice(0, 8)})`,
          createdAt: row.created_at,
        });
      }
    }

    if (this.config.triggers.runFailed) {
      if (hasTable(store, "runs")) {
        const rows = store.db
          .prepare(
            `SELECT id, task_id, round_id, backend, state, end_reason, ended_at, created_at
             FROM runs
             WHERE project_id = ? AND state IN ('failed', 'timed_out', 'interrupted_unknown')
             ORDER BY COALESCE(ended_at, created_at) DESC LIMIT 10`,
          )
          .all(projectId) as Array<{
          id: string;
          task_id: string;
          round_id: string;
          backend: string;
          state: string;
          end_reason: string | null;
          ended_at: string | null;
          created_at: string;
        }>;
        for (const row of rows) {
          const reason = row.end_reason?.trim() || row.state;
          events.push({
            id: `run:${row.id}`,
            kind: "run_failed",
            fingerprint: `run_failed:${projectId}:${row.id}:${row.state}`,
            title: "任务运行失败",
            detail: `后端 ${row.backend} 运行 ${row.id.slice(0, 8)} 状态为 ${row.state}：${reason}`,
            createdAt: row.ended_at ?? row.created_at,
          });
        }
      }

      if (hasTable(store, "development_rounds")) {
        const rows = store.db
          .prepare(
            `SELECT id, task_id, round_id, state, failure_reason, updated_at
             FROM development_rounds
             WHERE project_id = ? AND state IN ('failed', 'unknown', 'apply_conflict')
             ORDER BY updated_at DESC LIMIT 10`,
          )
          .all(projectId) as Array<{
          id: string;
          task_id: string;
          round_id: string;
          state: string;
          failure_reason: string | null;
          updated_at: string;
        }>;
        for (const row of rows) {
          const reason = row.failure_reason?.trim() || row.state;
          events.push({
            id: `devround-fail:${row.id}`,
            kind: "run_failed",
            fingerprint: `dev_round_failed:${projectId}:${row.id}:${row.state}`,
            title: "开发轮次执行异常",
            detail: `轮次 ${row.id.slice(0, 8)} 状态为 ${row.state}：${reason}`,
            createdAt: row.updated_at,
          });
        }
      }
    }

    if (this.config.triggers.roundVerified && hasTable(store, "development_rounds")) {
      const rows = store.db
        .prepare(
          `SELECT id, task_id, round_id, plan_id, plan_version, updated_at
           FROM development_rounds
           WHERE project_id = ? AND state = 'verified'
           ORDER BY updated_at DESC LIMIT 10`,
        )
        .all(projectId) as Array<{
        id: string;
        task_id: string;
        round_id: string;
        plan_id: string;
        plan_version: number;
        updated_at: string;
      }>;
      for (const row of rows) {
        events.push({
          id: `devround-verified:${row.id}`,
          kind: "round_verified",
          fingerprint: `round_verified:${projectId}:${row.id}`,
          title: "开发轮次验收通过，待合并",
          detail: `计划 ${row.plan_id.slice(0, 8)} v${row.plan_version} 已通过验证，等待确认应用`,
          createdAt: row.updated_at,
        });
      }
    }

    return events;
  }

  async processEvent(
    event: SupervisorEvent,
    options?: { clickUrl?: string | null; bypassCooldown?: boolean; skipAiTriage?: boolean },
  ): Promise<SupervisorDeliveryRecord | null> {
    const nowMs = this.now();
    const cooldownMs = this.config.cooldownSeconds * 1000;
    if (!options?.bypassCooldown && cooldownMs > 0) {
      const lastSent = this.cooldownByFingerprint.get(event.fingerprint);
      if (lastSent !== undefined && nowMs - lastSent < cooldownMs) {
        return null;
      }
    }

    let title = event.title;
    let summary = event.detail;
    let priority = defaultPriorityForEvent(event.kind);
    let suggestedAction = defaultSuggestedActionForEvent(event.kind);
    let aiTriaged = false;

    this.refreshDailyCounter();
    if (
      !options?.skipAiTriage &&
      event.kind !== "test" &&
      this.config.aiTriage.enabled &&
      this.dailyAiCalls < this.config.aiTriage.maxDailyCalls
    ) {
      const creds = this.resolveAiCredentials?.(this.config.aiTriage.backend);
      const effectiveApiKey = this.config.aiTriage.apiKey?.trim() || creds?.apiKey?.trim() || null;
      const effectiveBaseUrl = this.config.aiTriage.baseUrl?.trim() || creds?.baseUrl?.trim() || null;
      const hasCred = Boolean(
        resolveModelApiKey(this.config.aiTriage.backend, { apiKey: effectiveApiKey }),
      );
      if (hasCred) {
        this.dailyAiCalls += 1;
        const triaged = await runAiTriage(event, {
          backend: this.config.aiTriage.backend,
          model: this.config.aiTriage.model?.trim() || null,
          apiKey: effectiveApiKey,
          baseUrl: effectiveBaseUrl,
          fetchImpl: this.fetchImpl,
        });
        if (triaged) {
          aiTriaged = true;
          if (!triaged.notify) {
            this.cooldownByFingerprint.set(event.fingerprint, nowMs);
            const suppressedRecord: SupervisorDeliveryRecord = {
              id: randomUUID(),
              eventKind: event.kind,
              title: triaged.title || event.title,
              summary: triaged.summary || event.detail,
              priority: triaged.priority,
              aiTriaged: true,
              suppressed: true,
              delivered: false,
              channelType: this.config.channel.type,
              timestamp: new Date(nowMs).toISOString(),
            };
            this.recordDelivery(suppressedRecord);
            return suppressedRecord;
          }
          title = triaged.title;
          summary = triaged.summary;
          priority = triaged.priority;
          suggestedAction = triaged.suggestedAction || suggestedAction;
        }
      }
    }

    const clickUrl = options?.clickUrl !== undefined ? options.clickUrl : this.getClickUrl();
    const timestamp = new Date(nowMs).toISOString();
    const result = await sendPushNotification(
      this.config.channel,
      {
        title,
        summary,
        priority,
        eventKind: event.kind,
        clickUrl,
        suggestedAction,
        timestamp,
      },
      this.fetchImpl,
    );

    if (result.ok) {
      this.cooldownByFingerprint.set(event.fingerprint, nowMs);
    }

    const safeError = result.error
      ? redactTokenFromText(result.error, this.config.aiTriage.apiKey)
      : undefined;
    const record: SupervisorDeliveryRecord = {
      id: randomUUID(),
      eventKind: event.kind,
      title,
      summary,
      priority,
      aiTriaged,
      suppressed: false,
      delivered: result.ok,
      channelType: this.config.channel.type,
      ...(safeError ? { error: safeError } : {}),
      timestamp,
    };
    this.recordDelivery(record);
    return record;
  }

  async evaluateStore(store: WorkspaceStore): Promise<SupervisorDeliveryRecord[]> {
    this.lastCheckedAt = new Date(this.now()).toISOString();
    if (!this.config.enabled || !this.config.channel.url) {
      return [];
    }
    const events = this.collectStoreEvents(store);
    const results: SupervisorDeliveryRecord[] = [];
    for (const event of events) {
      const record = await this.processEvent(event);
      if (record) results.push(record);
    }
    return results;
  }

  async checkNow(): Promise<SupervisorDeliveryRecord[]> {
    if (this.closed || this.checking) return [];
    const store = this.getStore();
    if (!store) {
      this.lastCheckedAt = new Date(this.now()).toISOString();
      return [];
    }
    this.checking = true;
    try {
      return await this.evaluateStore(store);
    } finally {
      this.checking = false;
    }
  }

  async testNotify(clickUrl?: string | null): Promise<{ ok: boolean; delivered: boolean; error?: string }> {
    const nowIso = new Date(this.now()).toISOString();
    const event: SupervisorEvent = {
      id: `test:${randomUUID()}`,
      kind: "test",
      fingerprint: `test:${randomUUID()}`,
      title: "Personal AI Organization 测试通知",
      detail: "如果你在手机上看到这条消息，说明项目值守推送通道已联通。",
      createdAt: nowIso,
    };
    const record = await this.processEvent(event, {
      clickUrl: clickUrl !== undefined ? clickUrl : this.getClickUrl(),
      bypassCooldown: true,
      skipAiTriage: true,
    });
    if (!record) {
      return { ok: false, delivered: false, error: "测试通知未发送" };
    }
    return {
      ok: record.delivered,
      delivered: record.delivered,
      ...(record.error ? { error: record.error } : {}),
    };
  }

  close(): void {
    this.closed = true;
    this.stopWatcher();
  }
}
