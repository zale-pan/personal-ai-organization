import { createHash } from "node:crypto";
import { get } from "node:https";
import type { ModelApiProbeResult } from "./backend-probe.ts";
import { DEFAULT_DSH_MODEL } from "./role-backends.ts";

export interface DshConnection {
  apiKey?: string | null;
  baseUrl?: string | null;
  fetchImpl?: typeof fetch;
}

const endpoint = "https://api.deepseek.com/models";
const ttl = 5 * 60_000;

// The SDK's deepseek-official route uses /anthropic. Only send its credential
// to that same origin during discovery. Never redirect or quote service errors.
function official(url?: string | null): boolean {
  if (!url?.trim()) return true;
  try {
    const parsed = new URL(url);
    return parsed.origin === new URL(endpoint).origin && !parsed.username && !parsed.password &&
      !parsed.search && !parsed.hash && /^\/(v1\/?|anthropic\/?)?$/.test(parsed.pathname);
  } catch { return false; }
}

async function list(connection: DshConnection): Promise<ModelApiProbeResult> {
  const started = Date.now();
  const signal = AbortSignal.timeout(10_000);
  const headers = { Authorization: `Bearer ${connection.apiKey!.trim()}`, Accept: "application/json" };
  try {
    const response = connection.fetchImpl
      ? await connection.fetchImpl(endpoint, { method: "GET", headers, signal, redirect: "error" })
      : await new Promise<Response>((resolve, reject) => {
          const options = { headers, signal, autoSelectFamilyAttemptTimeout: 3000 };
          const req = get(endpoint, options, res => {
            if (res.statusCode !== 200) {
              res.resume();
              resolve(new Response(null, { status: res.statusCode ?? 500 }));
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("error", reject);
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > 1024 * 1024) res.destroy(new Error("oversized model response"));
              else chunks.push(chunk);
            });
            res.on("end", () => resolve(new Response(Buffer.concat(chunks).toString("utf8"))));
          });
          req.on("error", reject);
        });
    const meta = { latencyMs: Date.now() - started, httpStatus: response.status };
    if (response.status === 401 || response.status === 403) {
      return { ...meta, ok: false, status: "auth_error", reason: "DeepSeek 认证失败，请更新 DeepSeek API 密钥" };
    }
    if (response.status !== 200) return { ...meta, ok: false, status: "error", reason: `模型列表请求失败 (HTTP ${response.status})` };
    const data = (await response.json() as { data?: Array<{ id?: unknown }> }).data;
    const ids = new Set<string>();
    if (Array.isArray(data)) for (const item of data) {
      const id = item?.id;
      if (typeof id === "string" && /^[\w.-]{1,128}$/.test(id) && id !== connection.apiKey) ids.add(id);
    }
    if (!ids.size) return { ...meta, ok: false, status: "error", reason: "未获得可用的 DeepSeek 模型" };
    const models = [...ids].sort((a, b) => Number(b === DEFAULT_DSH_MODEL) - Number(a === DEFAULT_DSH_MODEL));
    return { ...meta, ok: true, status: "ready", modelsCount: models.length, sampleModels: models };
  } catch {
    return { ok: false, status: "error", latencyMs: Date.now() - started,
      reason: signal.aborted ? "DeepSeek 模型探测超时" : "无法读取 DeepSeek 模型列表，请检查网络" };
  }
}

export class DshAccess {
  private fingerprint = "";
  private last?: ModelApiProbeResult;
  private expires = 0;
  private pending?: Promise<ModelApiProbeResult>;
  private generation = 0;

  current(conn: DshConnection): ModelApiProbeResult | undefined {
    const fingerprint = createHash("sha256").update(JSON.stringify([conn.apiKey, conn.baseUrl])).digest("hex");
    if (fingerprint !== this.fingerprint) {
      this.generation++;
      this.fingerprint = fingerprint;
      this.last = this.pending = undefined;
    }
    if (!official(conn.baseUrl)) return { ok: false, status: "error", latencyMs: 0,
      reason: "DSH 仅使用 DeepSeek 官方地址，当前自定义 API 凭据不会发送给官方服务" };
    if (!conn.apiKey?.trim()) return { ok: false, status: "unconfigured", latencyMs: 0, reason: "请先配置 DeepSeek API 密钥" };
    return this.expires > Date.now() ? this.last : undefined;
  }

  check(conn: DshConnection, force = false): Promise<ModelApiProbeResult> {
    const result = this.current(conn);
    if (result && (!force || !official(conn.baseUrl) || !conn.apiKey?.trim())) return Promise.resolve(result);
    if (this.pending) return this.pending;
    const generation = this.generation;
    this.pending = list(conn).then(outcome => {
      if (generation !== this.generation) return { ok: false, status: "error", latencyMs: 0, reason: "凭据已更改，请重新探测" } as const;
      this.last = outcome;
      this.expires = Date.now() + (outcome.ok ? ttl : 30_000);
      this.pending = undefined;
      return outcome;
    });
    return this.pending;
  }

  reject(conn: DshConnection): void {
    this.current(conn);
    this.last = { ok: false, status: "auth_error", latencyMs: 0, reason: "DeepSeek 认证失败，请更新 DeepSeek API 密钥" };
    this.expires = Date.now() + 30_000;
    this.pending = undefined;
    this.generation++;
  }
}
