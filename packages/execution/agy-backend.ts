import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { getCandidate } from "../workspace/candidates.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import {
  INTERNAL_PREPARE_COMMAND,
  killProcessTree,
  MAX_STREAM_BYTES,
  pidAlive,
  prepareOsCommandSpec,
  QueueError,
  type Backend,
  type BackendContext,
  type BackendHandle,
  type BackendResult,
  type InternalCommandPreparableBackend,
  type PreparedCommandSpec,
} from "./backend.ts";
import { isPlainObject, pathEqualsCaseAware, pathIsInsideOrEqual } from "./codex-protocol.ts";
import { ProviderStore } from "./provider-store.ts";
import { AGY_DEFAULT_PROVIDER, type BackendModelCapability } from "./role-backends.ts";

export const AGY_BACKEND_ID = "agy";
export const AGY_BACKEND_VERSION = "1.4.12-adapter.1";
export const AGY_PROTOCOL_REFERENCE_VERSION = "1.4.12";
export const DEFAULT_AGY_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_AGY_TURN_TIMEOUT_MS = 180_000;
export const MAX_AGY_LINE_BYTES = 1_048_576;

const REQUIRED_HELP_FLAGS = [
  "--mode",
  "--sandbox",
  "--conversation",
  "--input-format",
  "--output-format",
] as const;

const SAFE_PERMISSION_MODES = new Set(["request-review", "plan", "read-only", "readonly"]);

const FORBIDDEN_AUTO_BINARIES = new Set(["antigravity.exe", "language_server.exe"]);

export interface AgyBackendOptions {
  executable?: string | null;
  argsPrefix?: string[];
  requestTimeoutMs?: number;
  turnTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface AgyFileIdentity {
  path: string;
  size: number;
  mtimeMs: number;
  sha256: string;
}

export interface AgyStatus {
  backend: typeof AGY_BACKEND_ID;
  backendVersion: string;
  available: boolean;
  executableConfigured: boolean;
  executableSource: "explicit" | "path" | "none";
  executablePath: string | null;
  fileIdentity: AgyFileIdentity | null;
  cliVersion: string | null;
  protocolReferenceVersion: string;
  provider: string;
  models: BackendModelCapability[];
  supportedFlags: string[];
  checkedAt: string | null;
  reason: string | null;
  running: boolean;
}

export interface ResolvedAgyExecutable {
  executablePath: string | null;
  source: "explicit" | "path" | "none";
  reason: string | null;
}

function buildSanitizedAgyEnv(extraEnv?: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const merged = { ...process.env, ...(extraEnv ?? {}) };
  for (const [k, v] of Object.entries(merged)) {
    if (typeof v !== "string") continue;
    const upper = k.toUpperCase();
    if (
      upper.includes("API_KEY") ||
      upper.includes("SECRET") ||
      upper.includes("TOKEN") ||
      upper.includes("PASSWORD")
    ) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

function resolveAgyConversationsDir(env: NodeJS.ProcessEnv): string {
  const override = env.PA_AGY_CONVERSATIONS_DIR?.trim();
  if (override) return resolve(override);
  const homeDir = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  return resolve(join(homeDir, ".gemini", "antigravity-cli", "conversations"));
}

function extractPrintableBlobText(blob: unknown): string {
  if (blob === null || blob === undefined) return "";
  const raw =
    typeof blob === "string"
      ? blob
      : blob instanceof Uint8Array
        ? Buffer.from(blob).toString("utf8")
        : String(blob);
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
}

// AGY can briefly hold an exclusive SQLite lock even after the CLI exits.
// Retry only the read, with no open connection or synchronous busy wait between attempts.
async function readNativeSteps<T>(dbPath: string, read: (db: DatabaseSync) => T): Promise<T> {
  const delays = [35, 90, 180, 350, 600, 900];
  for (let attempt = 0; ; attempt++) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 0 });
      return read(db);
    } catch (err) {
      const sqlite = err as { code?: string; errcode?: number };
      const primary = (sqlite?.errcode ?? 0) & 0xff;
      // Include extended SQLITE_BUSY (5) and SQLITE_LOCKED (6) codes only.
      if (attempt >= delays.length || sqlite?.code !== "ERR_SQLITE_ERROR" || (primary !== 5 && primary !== 6)) throw err;
    } finally {
      db?.close();
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, delays[attempt]));
  }
}

interface NativeTrajectoryInspection {
  status: "denied" | "verified_clean" | "unknown";
  reason: string | null;
  deniedStepIdx?: number;
  toolName?: string | null;
  callId?: string | null;
}

const NATIVE_DENIAL_PATTERN =
  /(permission check failed|user denied permission|permission denied|denied permission|tool denied|approval denied|access denied)/i;

export async function inspectNativeConversationSteps(dbPath: string, afterIdx: number): Promise<NativeTrajectoryInspection> {
  if (!existsSync(dbPath)) {
    return {
      status: "unknown",
      reason: "native agy conversation trajectory database missing (unknown)",
    };
  }
  try {
    const rows = await readNativeSteps(dbPath, db => db
      .prepare(
        "SELECT idx, step_type, status, error_details, permissions, step_payload FROM steps WHERE idx > ? ORDER BY idx ASC",
      )
      .all(afterIdx)) as Array<{
      idx: number;
      step_type: number;
      status: number;
      error_details: unknown;
      permissions: unknown;
      step_payload: unknown;
    }>;
    if (rows.length === 0) {
      return {
        status: "unknown",
        reason: "native agy trajectory has no new steps attributable to current turn (unknown)",
      };
    }
    for (const row of rows) {
      if (row.step_type === 14 || row.step_type === 15) continue;
      if (row.status === 3) continue;
      const errorText = extractPrintableBlobText(row.error_details);
      const permText = extractPrintableBlobText(row.permissions);
      const payloadText = extractPrintableBlobText(row.step_payload);
      const combinedErr = `${errorText} ${permText}`.trim();
      if (!combinedErr || !NATIVE_DENIAL_PATTERN.test(combinedErr)) continue;
      const toolMatch =
        combinedErr.match(/permission check failed for ([a-zA-Z0-9_.-]+)/i) ??
        combinedErr.match(/denied permission for ([a-zA-Z0-9_.-]+)/i) ??
        payloadText.match(/call_[A-Za-z0-9_-]+\s+([a-zA-Z0-9_.-]+)/);
      const callMatch = payloadText.match(/(call_[A-Za-z0-9_-]+)/);
      const toolName = toolMatch?.[1] ?? null;
      const callId = callMatch?.[1] ?? null;
      if (!toolName && !callId && row.step_type !== 132) continue;
      const boundedErr = combinedErr.slice(0, 240);
      return {
        status: "denied",
        reason: `native agy step ${row.idx} (${toolName ?? "tool"}) denied: ${boundedErr}`,
        deniedStepIdx: row.idx,
        toolName,
        callId,
      };
    }
    if (rows.some((r) => r.step_type !== 14 && r.status === 3)) {
      return { status: "verified_clean", reason: null };
    }
    if (rows.every((r) => r.step_type === 14)) {
      return {
        status: "unknown",
        reason: "native agy trajectory only recorded user input without completed assistant/tool output (unknown)",
      };
    }
    return {
      status: "unknown",
      reason: "native agy trajectory steps in current turn are incomplete or unattributable (unknown)",
    };
  } catch (err) {
    return {
      status: "unknown",
      reason: `failed to read native agy trajectory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function resolveAgyExecutable(
  explicitPath?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedAgyExecutable {
  const explicit = (explicitPath ?? env.PA_AGY_EXECUTABLE ?? "").trim();
  if (explicit) {
    if (!isAbsolute(explicit)) {
      return {
        executablePath: null,
        source: "explicit",
        reason: `指定的 agy 可执行文件路径必须为绝对路径: ${explicit}`,
      };
    }
    if (!existsSync(explicit)) {
      return {
        executablePath: null,
        source: "explicit",
        reason: `指定的 agy 可执行文件不存在: ${explicit}，请在群设置中重新选择`,
      };
    }
    const stat = statSync(explicit);
    if (!stat.isFile()) {
      return {
        executablePath: null,
        source: "explicit",
        reason: `指定的 agy 路径不是有效文件: ${explicit}，请在群设置中重新选择`,
      };
    }
    const base = basename(explicit).toLowerCase();
    if (FORBIDDEN_AUTO_BINARIES.has(base)) {
      return {
        executablePath: null,
        source: "explicit",
        reason: `禁止将桌面启动器或语言服务 (${base}) 作为 agy CLI 入口`,
      };
    }
    return { executablePath: resolve(explicit), source: "explicit", reason: null };
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  const dirs = pathEnv
    .split(delimiter)
    .map((d) => d.trim())
    .filter((d) => d.length > 0 && d !== ".");
  const candidates = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];

  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    for (const name of candidates) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) {
        try {
          if (statSync(candidate).isFile()) {
            return { executablePath: resolve(candidate), source: "path", reason: null };
          }
        } catch {
          /* continue scanning PATH */
        }
      }
    }
  }

  return {
    executablePath: null,
    source: "none",
    reason: "未在宿主 PATH 中发现日常安装的 agy.exe；请在群设置中手动指定 agy.exe 绝对路径",
  };
}

const runDiagnostic = promisify(execFile);

function fileStamp(path: string): string {
  const file = statSync(path, { bigint: true });
  if (!file.isFile()) throw new Error("invalid agy executable");
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("|");
}

export async function computeAgyFileIdentity(filePath: string, signal?: AbortSignal): Promise<AgyFileIdentity> {
  const st = statSync(filePath);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath, { signal })) hash.update(chunk);
  return {
    path: resolve(filePath),
    size: st.size,
    mtimeMs: st.mtimeMs,
    sha256: hash.digest("hex"),
  };
}

export function parseAgyVersionOutput(stdout: string): string | null {
  const firstLine = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  if (!firstLine) return null;
  const match = firstLine.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return match ? match[1]! : firstLine;
}

export function parseAgyModelsOutput(stdout: string): BackendModelCapability[] {
  const seen = new Set<string>();
  const out: BackendModelCapability[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf("\t");
    const id = (tabIdx >= 0 ? line.slice(0, tabIdx) : line.split(/\s+/)[0] ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    // Protocol reference 1.4.12 only proves model IDs via `agy models`; per-model effort matrix is unverified.
    out.push({
      id,
      efforts: [],
      defaultEffort: null,
      verified: true,
    });
  }
  return out;
}

export function parseAgyHelpFlags(stdout: string): string[] {
  const found = new Set<string>();
  const matches = stdout.match(/--[a-z0-9-]+/gi) ?? [];
  for (const m of matches) {
    found.add(m.toLowerCase());
  }
  return Array.from(found).sort();
}

export class AgyStreamParser {
  private buffer = "";

  push(chunk: string | Buffer): Array<
    | { ok: true; frame: Record<string, unknown> }
    | { ok: false; rawLine: string; reason: string }
  > {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const out: Array<
      | { ok: true; frame: Record<string, unknown> }
      | { ok: false; rawLine: string; reason: string }
    > = [];
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) {
        if (Buffer.byteLength(this.buffer, "utf8") > MAX_AGY_LINE_BYTES) {
          out.push({ ok: false, rawLine: "", reason: "agy stream-json frame exceeded max line bytes" });
          this.buffer = "";
        }
        break;
      }
      const rawLine = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (Buffer.byteLength(trimmed, "utf8") > MAX_AGY_LINE_BYTES) {
        out.push({ ok: false, rawLine: trimmed.slice(0, 128), reason: "agy stream-json frame exceeded max line bytes" });
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!isPlainObject(parsed)) {
          out.push({ ok: false, rawLine: trimmed, reason: "agy stream-json line is not a JSON object" });
        } else {
          out.push({ ok: true, frame: parsed });
        }
      } catch (err) {
        out.push({
          ok: false,
          rawLine: trimmed,
          reason: `malformed agy stream-json frame: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    return out;
  }

  flushRemainder(): { ok: false; rawLine: string; reason: string } | null {
    const trimmed = this.buffer.trim();
    this.buffer = "";
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isPlainObject(parsed)) {
        return { ok: false, rawLine: trimmed, reason: "truncated/non-object trailing agy stream-json frame" };
      }
      return null;
    } catch {
      return { ok: false, rawLine: trimmed, reason: "truncated trailing agy stream-json frame" };
    }
  }
}

function copyCandidateInputsIsolated(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".personal-agent" || entry.name === ".git") continue;
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyCandidateInputsIsolated(srcPath, destPath);
    } else if (st.isFile()) {
      copyFileSync(srcPath, destPath);
    }
  }
}

export class AgyBackend implements Backend, InternalCommandPreparableBackend {
  readonly id = AGY_BACKEND_ID;
  readonly version = AGY_BACKEND_VERSION;
  private options: AgyBackendOptions;
  private store: WorkspaceStore | null;
  private activeChildren = new Set<ChildProcess>();
  private activeCancels = new Map<string, () => Promise<{ confirmed: boolean }>>();
  private cachedKey: string | null = null;
  private lastStatus: AgyStatus;

  constructor(store: WorkspaceStore | null = null, options: AgyBackendOptions = {}) {
    this.store = store;
    this.options = options;
    this.lastStatus = {
      backend: AGY_BACKEND_ID,
      backendVersion: AGY_BACKEND_VERSION,
      available: false,
      executableConfigured: false,
      executableSource: "none",
      executablePath: null,
      fileIdentity: null,
      cliVersion: null,
      protocolReferenceVersion: AGY_PROTOCOL_REFERENCE_VERSION,
      provider: AGY_DEFAULT_PROVIDER,
      models: [],
      supportedFlags: [],
      checkedAt: null,
      reason: "请在成员设置中检查 AGY 的安装路径和可用模型。",
      running: false,
    };
  }

  private probe?: { controller: AbortController; force: boolean; result: Promise<AgyStatus> };
  private checkedStamp?: string;

  get configured() {
    return !!(this.options.executable || (this.options.env ?? process.env).PA_AGY_EXECUTABLE?.trim());
  }

  get checking() { return !!this.probe; }

  setExecutable(executable: string | null): Promise<AgyStatus> {
    if (executable !== this.options.executable) {
      this.probe?.controller.abort();
      this.probe = undefined;
      this.options = { ...this.options, executable };
      this.cachedKey = null;
      this.checkedStamp = undefined;
      this.lastStatus = {
        ...this.lastStatus, available: false, executableConfigured: this.configured,
        executableSource: "none", executablePath: null, fileIdentity: null, cliVersion: null,
        models: [], supportedFlags: [], checkedAt: null, reason: "正在检查 AGY，请稍候。",
      };
    }
    return this.check(true);
  }

  getStatus(): AgyStatus {
    return {
      ...this.lastStatus,
      running: this.activeChildren.size > 0,
    };
  }

  check(force = false): Promise<AgyStatus> {
    if (this.probe) {
      this.probe.force ||= force;
      return this.probe.result;
    }
    const controller = new AbortController();
    const result = this.inspectProgram(controller.signal).finally(() => {
      if (this.probe?.controller === controller) this.probe = undefined;
    });
    this.probe = { controller, force, result };
    return result;
  }

  private async inspectProgram(signal: AbortSignal): Promise<AgyStatus> {
    const options = this.options;
    const status: AgyStatus = {
      ...this.getStatus(), available: false, executableConfigured: this.configured,
      executableSource: "none", executablePath: null, fileIdentity: null, cliVersion: null,
      models: [], supportedFlags: [], checkedAt: new Date().toISOString(), reason: null,
    };
    let stamp: string | undefined;
    const finish = (reason: string | null, key: string | null = null) => {
      if (signal.aborted || options !== this.options) {
        return { ...status, available: false, reason: "AGY 设置已变化，请重新检查。", models: [] };
      }
      this.cachedKey = key;
      this.checkedStamp = !reason ? stamp : undefined;
      this.lastStatus = { ...status, available: !reason, reason };
      return this.getStatus();
    };
    const timeoutMs = options.requestTimeoutMs ?? DEFAULT_AGY_REQUEST_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) {
      return finish("AGY 探测时限无效。");
    }
    const limit = AbortSignal.timeout(Math.min(3 * timeoutMs, 45_000));
    const abort = AbortSignal.any([signal, limit]);
    let step = "读取程序";
    try {
      const resolved = resolveAgyExecutable(options.executable, options.env ?? process.env);
      const executable = resolved.executablePath;
      status.executableConfigured = resolved.source === "explicit" || !!executable;
      status.executablePath = executable;
      status.executableSource = resolved.source;
      if (!executable) return finish(resolved.reason ?? "未找到 AGY 程序。");

      stamp = fileStamp(executable);
      const fileId = status.fileIdentity = await computeAgyFileIdentity(executable, abort);
      const env = buildSanitizedAgyEnv(options.env);
      const prefix = options.argsPrefix ?? [];
      const verify = () => {
        abort.throwIfAborted();
        if (options !== this.options || fileStamp(executable) !== stamp) {
          throw new Error("changed");
        }
      };
      const run = async (arg: string) => {
        verify();
        step = arg;
        const command = runDiagnostic(executable, [...prefix, arg], {
          encoding: "utf8", timeout: timeoutMs, signal: abort, killSignal: "SIGKILL",
          maxBuffer: MAX_AGY_LINE_BYTES, windowsHide: true, env,
        });
        command.child.stdin?.end();
        const output = await command;
        verify();
        return output;
      };
      const version = await run("--version");
      status.cliVersion = parseAgyVersionOutput(version.stdout);
      if (!status.cliVersion) return finish("AGY 未返回版本信息。");
      const key = [fileId.path, fileId.sha256, status.cliVersion].join("|");
      if (!this.probe?.force && this.cachedKey === key && this.lastStatus.checkedAt !== null) {
        status.supportedFlags = this.lastStatus.supportedFlags;
        status.models = this.lastStatus.models;
        return finish(this.lastStatus.reason, key);
      }
      const help = await run("--help");
      status.supportedFlags = parseAgyHelpFlags(help.stdout + "\n" + help.stderr);
      const missing = REQUIRED_HELP_FLAGS.filter(flag => !status.supportedFlags.includes(flag));
      if (missing.length) return finish("当前 agy CLI (" + status.cliVersion + ") 缺少必需协议参数: " + missing.join(", "), key);
      const models = await run("models");
      status.models = parseAgyModelsOutput(models.stdout);
      if (!status.models.length) return finish("agy models 未返回任何可用模型", key);
      return finish(null, key);
    } catch (err) {
      const failure = err as { killed?: boolean; stderr?: string };
      if (limit.aborted || failure.killed) return finish("AGY " + step + " 超时，请重新探测。");
      if (/auth|login|登录|鉴权/i.test(failure.stderr ?? "")) return finish("请先登录 AGY，再重新探测。");
      return finish("AGY " + step + " 执行失败，请检查程序和成员设置。");
    }
  }

  [INTERNAL_PREPARE_COMMAND] = (_context: BackendContext): PreparedCommandSpec => {
    // The queue needs only the command binding here. The actual version,
    // identity and model checks run asynchronously in start, before spawning.
    const status = resolveAgyExecutable(this.options.executable, this.options.env ?? process.env);
    return prepareOsCommandSpec({
      executable: status.executablePath ?? "agy.exe",
      args: [...(this.options.argsPrefix ?? []), "--mode", "plan", "--sandbox", "--input-format", "stream-json", "--output-format", "stream-json"],
      cwd: this.store?.root ?? process.cwd(),
      env: {},
    });
  };

  async start(context: BackendContext): Promise<BackendHandle> {
    if (!this.store) {
      throw new QueueError("UNSUPPORTED_BACKEND", "AgyBackend requires WorkspaceStore to run jobs");
    }
    if (!context.agentRequestId) {
      throw new QueueError("INVALID_INPUT", "agentRequestId is required for agy backend");
    }
    const providerStore = new ProviderStore(this.store);
    const request = providerStore.getAgentRequest(context.agentRequestId);
    if (!request) {
      throw new QueueError("NOT_FOUND", `agentRequest '${context.agentRequestId}' not found`);
    }

    const unavailable = (endReason: string): BackendHandle => ({
      sessionId: request.sessionId ?? "agy-unavailable",
      finished: Promise.resolve({ state: "failed", exitCode: 1, endReason }),
      cancel: async () => ({ confirmed: true }),
      probe: async () => ({ running: false, identityConfirmed: true }),
    });
    const options = this.options;
    const status = await this.check();
    if (!status.available || !status.executablePath) {
      return unavailable(status.reason ?? "agy CLI is unavailable");
    }
    const checkedStamp = this.checkedStamp;

    const existingSession = request.sessionId
      ? providerStore.getSession(request.sessionId)
      : null;
    if (request.sessionId && !existingSession) {
      throw new QueueError("NOT_FOUND", `agentSession '${request.sessionId}' not found`);
    }
    if (existingSession) {
      if (
        existingSession.projectId !== this.store.projectId ||
        existingSession.roleId !== request.roleId ||
        existingSession.backend !== AGY_BACKEND_ID
      ) {
        throw new QueueError("IDENTITY_MISMATCH", "agy session project/role/backend mismatch");
      }
      if (!existingSession.threadId) {
        throw new QueueError("IDENTITY_MISMATCH", "agy session missing conversation_id");
      }
    }

    const agyCwdBase = resolve(join(this.store.dataPath, "agy-cwd"));
    const runsBaseDir = resolve(join(this.store.dataPath, "runs"));
    let realCandidatePath: string | null = null;
    if (request.candidateId) {
      try {
        const cand = await getCandidate(this.store, request.candidateId);
        if (!cand.sourcePath || !existsSync(cand.sourcePath)) {
          return {
            sessionId: existingSession?.id ?? "candidate-missing",
            finished: Promise.resolve({
              state: "failed",
              exitCode: 1,
              endReason: `candidate '${request.candidateId}' source_path not found`,
            }),
            cancel: async () => ({ confirmed: true }),
            probe: async () => ({ running: false, identityConfirmed: true }),
          };
        }
        realCandidatePath = resolve(cand.sourcePath);
      } catch (err) {
        return {
          sessionId: existingSession?.id ?? "candidate-missing",
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: `candidate '${request.candidateId}' lookup failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
    }

    let boundCwd: string;
    let expectedPermissionMode: string | null = null;
    const sessionBindingPath = existingSession ? join(agyCwdBase, `session-${existingSession.id}.json`) : null;
    if (existingSession) {
      type AgySessionBinding = {
        sessionId?: string;
        firstRunId?: string;
        cwd?: string;
        permissionMode?: string;
        candidateId?: string;
        networkAccess?: boolean;
        approvalsReviewer?: string;
      };
      type AgyFirstRunEvidence = {
        sessionId?: string;
        conversationId?: string;
        cwd?: string;
        permissionMode?: string;
        candidateId?: string | null;
      };
      const readJsonFile = <T>(filePath: string | null): T | null => {
        if (!filePath || !existsSync(filePath)) return null;
        try {
          return JSON.parse(readFileSync(filePath, "utf8")) as T;
        } catch {
          return null;
        }
      };
      const firstRunRow = this.store.db
        .prepare("SELECT run_id FROM agent_attempts WHERE session_id = ? AND project_id = ? ORDER BY rowid ASC LIMIT 1")
        .get(existingSession.id, this.store.projectId) as { run_id?: string } | undefined;
      const firstRunId = typeof firstRunRow?.run_id === "string" ? firstRunRow.run_id.trim() : "";
      const firstEvidencePath = firstRunId
        ? join(this.store.dataPath, "runs", firstRunId, "agy-evidence.json")
        : null;
      const firstEvidence = readJsonFile<AgyFirstRunEvidence>(firstEvidencePath);
      const boundInfo = readJsonFile<AgySessionBinding>(sessionBindingPath);
      const sessRoot = boundInfo?.cwd ?? "";
      const firstCwd = firstEvidence?.cwd ?? "";
      const firstPerm = typeof firstEvidence?.permissionMode === "string" ? firstEvidence.permissionMode.trim().toLowerCase() : "";
      const boundPerm = typeof boundInfo?.permissionMode === "string" ? boundInfo.permissionMode.trim().toLowerCase() : "";
      if (
        !firstRunId ||
        !firstEvidence ||
        firstEvidence.sessionId !== existingSession.id ||
        firstEvidence.conversationId !== existingSession.threadId ||
        typeof firstCwd !== "string" ||
        !firstCwd.trim() ||
        !SAFE_PERMISSION_MODES.has(firstPerm) ||
        !boundInfo ||
        boundInfo.sessionId !== existingSession.id ||
        boundInfo.firstRunId !== firstRunId ||
        typeof sessRoot !== "string" ||
        !sessRoot.trim() ||
        !SAFE_PERMISSION_MODES.has(boundPerm) ||
        !pathEqualsCaseAware(firstCwd, sessRoot) ||
        firstPerm !== boundPerm ||
        !existsSync(sessRoot) ||
        !statSync(sessRoot).isDirectory() ||
        !pathIsInsideOrEqual(sessRoot, agyCwdBase) ||
        pathEqualsCaseAware(sessRoot, this.store.root) ||
        (realCandidatePath && pathEqualsCaseAware(sessRoot, realCandidatePath)) ||
        (request.candidateId && boundInfo.candidateId !== request.candidateId) ||
        boundInfo.networkAccess !== false ||
        boundInfo.approvalsReviewer !== "user"
      ) {
        return {
          sessionId: existingSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "agy resumed session isolated cwd or permission binding cannot be verified against authoritative first-run evidence",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      boundCwd = resolve(sessRoot);
      expectedPermissionMode = firstPerm;
    } else {
      boundCwd = resolve(join(agyCwdBase, context.runId));
      mkdirSync(boundCwd, { recursive: true });
      if (realCandidatePath) {
        copyCandidateInputsIsolated(realCandidatePath, boundCwd);
      }
      if (
        pathEqualsCaseAware(boundCwd, this.store.root) ||
        (realCandidatePath && pathEqualsCaseAware(boundCwd, realCandidatePath))
      ) {
        return {
          sessionId: "agy-isolation-failed",
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "agy isolated cwd failed isolation check",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
    }

    const args = [
      ...(this.options.argsPrefix ?? []),
      "--mode",
      "plan",
      "--sandbox",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ];
    if (request.model) {
      args.push("--model", request.model);
    }
    if (request.effort) {
      args.push("--effort", request.effort);
    }
    if (existingSession?.threadId) {
      args.push("--conversation", existingSession.threadId);
    }

    const env = buildSanitizedAgyEnv(this.options.env);
    const conversationsDir = resolveAgyConversationsDir(env);
    let baselineMaxStepIdx = -1;
    if (existingSession?.threadId) {
      try {
        const dbPath = join(conversationsDir, `${existingSession.threadId}.db`);
        const row = await readNativeSteps(dbPath, db =>
          db.prepare("SELECT COALESCE(MAX(idx), -1) AS max_idx FROM steps").get());
        if (typeof row?.max_idx !== "number" || !Number.isSafeInteger(row.max_idx)) throw new Error("invalid step index");
        baselineMaxStepIdx = row.max_idx;
      } catch (err) {
        // Never attribute old conversation steps to this request if the baseline is unreadable.
        return {
          sessionId: existingSession.id,
          finished: Promise.resolve({
            state: "failed", exitCode: 1,
            endReason: `failed to read native agy trajectory baseline: ${err instanceof Error ? err.message : String(err)}`,
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
    }
    // Cancellation and configuration changes can arrive during discovery,
    // candidate lookup or the retried native baseline read.
    try {
      if (!this.store.db.isOpen || !this.store.db.prepare(
        "SELECT 1 FROM run_queue_jobs WHERE id = ? AND run_id = ? AND attempt = ? AND owner_token = ? AND state = 'starting'",
      ).get(context.jobId, context.runId, context.attempt, context.ownerToken) ||
          this.options !== options || !checkedStamp || checkedStamp !== this.checkedStamp ||
          fileStamp(status.executablePath) !== checkedStamp ||
          this.lastStatus.fileIdentity?.sha256 !== status.fileIdentity?.sha256) {
        return unavailable("任务已停止或 AGY 配置已变化，未派发任务。");
      }
    } catch {
      return unavailable("无法核对任务或 AGY 程序，未派发任务。");
    }
    const child = spawn(status.executablePath, args, {
      cwd: boundCwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.activeChildren.add(child);

    let stdoutAcc = "";
    let stderrAcc = "";
    const parser = new AgyStreamParser();
    let sawInit = false;
    let boundConversationId: string | null = existingSession?.threadId ?? null;
    let activeSession = existingSession;
    let sawResult = false;
    let duplicateOrConflictResult = false;
    let malformedReason: string | null = null;
    let protocolMismatchReason: string | null = null;
    let toolDeniedReason: string | null = null;
    let denialSource: "stream" | "native_trajectory" | null = null;
    let nativeEvidenceStatus: "stream_denied" | "denied" | "verified_clean" | "unknown" | null = null;
    let nativeEvidenceReason: string | null = null;
    let nativeDeniedStepIdx: number | null = null;
    let resultStatus: string | null = null;
    let resultResponse = "";
    let accumulatedAssistantText = "";
    let observedActualModel: string | null = null;
    let observedActualEffort: string | null = null;
    let observedPermissionMode: string | null = null;
    let cancelRequested = false;
    let timedOut = false;

    const turnTimeoutMs = this.options.turnTimeoutMs ?? DEFAULT_AGY_TURN_TIMEOUT_MS;
    const handshakeTimeoutMs = this.options.requestTimeoutMs ?? DEFAULT_AGY_REQUEST_TIMEOUT_MS;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let handshakeTimer: NodeJS.Timeout | null = null;
    let promptSent = false;
    let wakeResolve!: () => void;
    const wakePromise = new Promise<void>((r) => {
      wakeResolve = r;
    });

    const killRunProcess = async (): Promise<boolean> => {
      if (child.exitCode !== null || child.signalCode !== null) return true;
      if (child.pid) {
        await killProcessTree(child.pid).catch(() => undefined);
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
      return child.exitCode !== null || child.signalCode !== null || !pidAlive(child.pid);
    };

    const handleFrame = (frame: Record<string, unknown>) => {
      const ev = typeof frame.event === "string" ? frame.event : typeof frame.type === "string" ? frame.type : "";
      const frameConvId = typeof frame.conversation_id === "string" ? frame.conversation_id.trim() : "";

      if (ev === "init") {
        if (sawInit) {
          protocolMismatchReason = "duplicate init frame in agy stream";
          return;
        }
        if (!frameConvId) {
          protocolMismatchReason = "agy init frame missing conversation_id";
          return;
        }
        if (existingSession?.threadId && frameConvId !== existingSession.threadId) {
          protocolMismatchReason = `agy resumed conversation_id mismatch: expected '${existingSession.threadId}', got '${frameConvId}'`;
          return;
        }
        const initObj = isPlainObject(frame.init) ? frame.init : null;
        if (!initObj) {
          protocolMismatchReason = "agy init frame missing init metadata object";
          return;
        }
        if (typeof initObj.cwd !== "string" || !pathEqualsCaseAware(initObj.cwd, boundCwd)) {
          protocolMismatchReason = `agy init.cwd '${String(initObj.cwd)}' disagrees with bound cwd '${boundCwd}'`;
          return;
        }
        if (typeof initObj.permission_mode !== "string" || !initObj.permission_mode.trim()) {
          protocolMismatchReason = "agy init frame missing valid string permission_mode";
          return;
        }
        const pm = initObj.permission_mode.trim().toLowerCase();
        if (!SAFE_PERMISSION_MODES.has(pm)) {
          protocolMismatchReason = `unsafe agy permission_mode '${initObj.permission_mode}'`;
          return;
        }
        if (expectedPermissionMode !== null && pm !== expectedPermissionMode) {
          protocolMismatchReason = `agy resumed permission_mode '${pm}' disagrees with first-run permission_mode '${expectedPermissionMode}'`;
          return;
        }
        observedPermissionMode = pm;
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        boundConversationId = frameConvId;
        if (typeof initObj.model === "string" && initObj.model.trim()) {
          observedActualModel = initObj.model.trim();
        }
        if (typeof initObj.effort === "string" && initObj.effort.trim()) {
          observedActualEffort = initObj.effort.trim();
        }
        if (!activeSession) {
          const createdSession = providerStore.createSession({
            roleId: request.roleId,
            taskId: request.taskId,
            roundId: request.roundId,
            candidateId: request.candidateId,
            backend: AGY_BACKEND_ID,
            backendVersion: AGY_BACKEND_VERSION,
            threadId: boundConversationId,
            provider: request.provider,
            model: request.model,
            effort: request.effort,
            memberConfigVersion: request.memberConfigVersion,
            memberConfigFingerprint: request.memberConfigFingerprint,
            purpose: request.purpose,
            visibility: request.visibility,
            effectivePolicy: {
              ...request.effectivePolicy,
              writableRoot: boundCwd,
              networkAccess: false,
            },
          });
          const firstEvidenceDir = context.artifactRoot ?? join(runsBaseDir, context.runId);
          const firstEvidencePath = join(firstEvidenceDir, "agy-evidence.json");
          const createdBindingPath = join(agyCwdBase, `session-${createdSession.id}.json`);
          try {
            mkdirSync(firstEvidenceDir, { recursive: true });
            writeFileSync(
              firstEvidencePath,
              JSON.stringify(
                {
                  sessionId: createdSession.id,
                  executablePath: status.executablePath,
                  cliVersion: status.cliVersion,
                  fileSha256: status.fileIdentity?.sha256 ?? null,
                  conversationId: boundConversationId,
                  cwd: boundCwd,
                  permissionMode: pm,
                  candidateId: request.candidateId ?? null,
                },
                null,
                2,
              ),
              "utf8",
            );
            mkdirSync(agyCwdBase, { recursive: true });
            writeFileSync(
              createdBindingPath,
              JSON.stringify({
                sessionId: createdSession.id,
                firstRunId: context.runId,
                cwd: boundCwd,
                permissionMode: pm,
                candidateId: request.candidateId,
                networkAccess: false,
                approvalsReviewer: request.effectivePolicy.approvalsReviewer,
              }),
              "utf8",
            );
          } catch (err) {
            try {
              rmSync(createdBindingPath, { force: true });
            } catch {
              /* best effort cleanup */
            }
            protocolMismatchReason = `failed to persist authoritative agy first-run binding: ${err instanceof Error ? err.message : String(err)}`;
            return;
          }
          activeSession = createdSession;
        }
        sawInit = true;
        providerStore.recordAttemptStart({
          jobId: context.jobId,
          runId: context.runId,
          attempt: context.attempt,
          agentRequestId: request.id,
          sessionId: activeSession.id,
          threadId: boundConversationId,
          mode: existingSession ? "resume" : "start",
        });
        providerStore.recordAttemptTurnId(context.jobId, context.attempt, `agy-turn-${context.runId}`);

        if (!promptSent && !cancelRequested && !timedOut) {
          promptSent = true;
          try {
            const userFrame = `${JSON.stringify({ event: "user", message: { content: request.prompt } })}\n`;
            child.stdin?.write(userFrame, "utf8");
            child.stdin?.end();
          } catch (err) {
            malformedReason = `failed to write agy stdin: ${err instanceof Error ? err.message : String(err)}`;
            void killRunProcess();
          }
        }
        return;
      }

      if (!sawInit) {
        protocolMismatchReason = `agy emitted '${ev || "unknown"}' frame before init`;
        return;
      }
      if (frameConvId && boundConversationId && frameConvId !== boundConversationId) {
        protocolMismatchReason = `agy frame conversation_id '${frameConvId}' disagrees with bound '${boundConversationId}'`;
        return;
      }

      if (ev === "tool_result" || ev === "tool_error") {
        const st = typeof frame.status === "string" ? frame.status.toLowerCase() : "";
        const denied = frame.denied === true || st === "denied" || st === "error";
        if (denied) {
          toolDeniedReason =
            typeof frame.error === "string"
              ? frame.error
              : typeof frame.message === "string"
                ? frame.message
                : "agy tool execution denied";
          denialSource = "stream";
        }
        return;
      }

      if (ev === "message" || ev === "assistant" || ev === "delta") {
        const content =
          typeof frame.delta === "string"
            ? frame.delta
            : typeof frame.text === "string"
              ? frame.text
              : isPlainObject(frame.message) && typeof frame.message.content === "string"
                ? frame.message.content
                : "";
        if (content) {
          accumulatedAssistantText += content;
        }
        return;
      }

      if (ev === "result") {
        if (sawResult) {
          duplicateOrConflictResult = true;
          return;
        }
        sawResult = true;
        const resObj = isPlainObject(frame.result) ? frame.result : null;
        if (!resObj) {
          malformedReason = "agy result frame missing result object";
          return;
        }
        resultStatus = typeof resObj.status === "string" ? resObj.status.trim().toLowerCase() : null;
        resultResponse = typeof resObj.response === "string" ? resObj.response : accumulatedAssistantText;
        if (typeof resObj.model === "string" && resObj.model.trim()) {
          observedActualModel = resObj.model.trim();
        }
        if (typeof resObj.effort === "string" && resObj.effort.trim()) {
          observedActualEffort = resObj.effort.trim();
        }
        if (resObj.denied === true || resultStatus === "error") {
          toolDeniedReason =
            toolDeniedReason ??
            (resultResponse || "agy returned error result status");
          denialSource = denialSource ?? "stream";
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      if (Buffer.byteLength(stdoutAcc, "utf8") < MAX_STREAM_BYTES) {
        stdoutAcc += str;
      }
      for (const item of parser.push(str)) {
        if (!item.ok) {
          malformedReason = malformedReason ?? item.reason;
          void killRunProcess();
          break;
        }
        handleFrame(item.frame);
        if (protocolMismatchReason || duplicateOrConflictResult || malformedReason) {
          void killRunProcess();
          break;
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(stderrAcc, "utf8") < MAX_STREAM_BYTES) {
        stderrAcc += chunk.toString("utf8");
      }
    });

    const closePromise = new Promise<number | null>((resolveClose) => {
      child.once("error", (err) => {
        malformedReason = malformedReason ?? `agy spawn error: ${err.message}`;
        resolveClose(null);
      });
      child.once("close", (code) => {
        resolveClose(code);
      });
    });

    // Wait for verified init frame before writing user prompt to stdin.
    handshakeTimer = setTimeout(() => {
      if (!sawInit) {
        timedOut = true;
        protocolMismatchReason = protocolMismatchReason ?? `agy init handshake timed out after ${handshakeTimeoutMs}ms`;
        void killRunProcess();
        wakeResolve();
      }
    }, handshakeTimeoutMs);
    handshakeTimer.unref?.();

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      void killRunProcess();
      wakeResolve();
    }, turnTimeoutMs);
    timeoutTimer.unref?.();

    const runCancel = async (): Promise<{ confirmed: boolean }> => {
      cancelRequested = true;
      const confirmed = await killRunProcess();
      await Promise.race([closePromise, new Promise<void>((r) => setTimeout(r, 1_500))]);
      const exited = child.exitCode !== null || child.signalCode !== null || !pidAlive(child.pid);
      return { confirmed: confirmed || exited };
    };
    this.activeCancels.set(context.runId, runCancel);

    const finished: Promise<BackendResult> = (async () => {
      const exitCode = await Promise.race([
        closePromise,
        wakePromise.then(async () => {
          await killRunProcess();
          return await closePromise;
        }),
      ]);
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      this.activeChildren.delete(child);

      const trailing = parser.flushRemainder();
      if (trailing && !malformedReason) {
        malformedReason = trailing.reason;
      }

      if (
        !cancelRequested &&
        !timedOut &&
        !protocolMismatchReason &&
        !malformedReason &&
        !duplicateOrConflictResult &&
        sawInit &&
        sawResult
      ) {
        if (toolDeniedReason) {
          nativeEvidenceStatus = "stream_denied";
        } else if (resultStatus === "success" && exitCode === 0) {
          const dbPath = boundConversationId ? join(conversationsDir, `${boundConversationId}.db`) : "";
          const inspection = dbPath
            ? await inspectNativeConversationSteps(dbPath, baselineMaxStepIdx)
            : ({ status: "unknown", reason: "missing conversation_id for native agy trajectory check" } as const);
          nativeEvidenceStatus = inspection.status;
          nativeEvidenceReason = inspection.reason;
          if (inspection.status === "denied" && inspection.reason) {
            toolDeniedReason = inspection.reason;
            denialSource = "native_trajectory";
            nativeDeniedStepIdx = inspection.deniedStepIdx ?? null;
          }
        }
      }

      this.activeCancels.delete(context.runId);
      if (context.artifactRoot) {
        try {
          mkdirSync(context.artifactRoot, { recursive: true });
          writeFileSync(
            join(context.artifactRoot, "agy-evidence.json"),
            JSON.stringify(
              {
                sessionId: activeSession?.id ?? existingSession?.id ?? null,
                executablePath: status.executablePath,
                cliVersion: status.cliVersion,
                fileSha256: status.fileIdentity?.sha256 ?? null,
                conversationId: boundConversationId,
                cwd: boundCwd,
                permissionMode: observedPermissionMode ?? expectedPermissionMode ?? null,
                requestedModel: request.model,
                requestedEffort: request.effort,
                actualModel: observedActualModel ?? "unknown",
                actualEffort: request.effort ? (observedActualEffort ?? "unknown") : null,
                exitCode,
                resultStatus,
                toolDeniedReason,
                denialSource,
                nativeEvidenceStatus,
                nativeEvidenceReason,
                nativeDeniedStepIdx,
                malformedReason,
                protocolMismatchReason,
              },
              null,
              2,
            ),
            "utf8",
          );
        } catch {
          /* non-fatal artifact write */
        }
      }

      let state: BackendResult["state"];
      let endReason: string;

      if (cancelRequested) {
        const exited = child.exitCode !== null || child.signalCode !== null || !pidAlive(child.pid);
        state = exited ? "cancelled" : "interrupted_unknown";
        endReason = exited ? "cancelled" : "cancellation exit unconfirmed";
      } else if (timedOut) {
        state = "timed_out";
        endReason = `agy turn timed out after ${turnTimeoutMs}ms`;
      } else if (protocolMismatchReason) {
        state = "failed";
        endReason = protocolMismatchReason;
      } else if (malformedReason || duplicateOrConflictResult) {
        state = "interrupted_unknown";
        endReason = malformedReason ?? "duplicate/conflicting result frame in agy stream";
      } else if (!sawInit) {
        state = "failed";
        endReason = "agy exited without emitting init frame";
      } else if (!sawResult) {
        state = "interrupted_unknown";
        endReason = `agy exited (code=${String(exitCode)}) without terminal result frame`;
      } else if (toolDeniedReason || resultStatus !== "success") {
        state = "failed";
        endReason = toolDeniedReason ?? `agy result status '${String(resultStatus)}'`;
      } else if (nativeEvidenceStatus === "unknown") {
        state = "interrupted_unknown";
        endReason = nativeEvidenceReason ?? "native agy trajectory evidence missing or unattributable (unknown)";
      } else if (exitCode !== 0) {
        state = "interrupted_unknown";
        endReason = `agy exited with non-zero code ${String(exitCode)} after result`;
      } else {
        state = "succeeded";
        endReason = "completed";
      }

      let resultMessageId: string | null = null;
      const finalText = (resultResponse || accumulatedAssistantText).trim();
      if (state === "succeeded" && finalText && activeSession) {
        const roleRow = this.store!.db.prepare("SELECT name FROM roles WHERE id = ?").get(request.roleId) as
          | { name?: string }
          | undefined;
        const msg = providerStore.persistTurnAssistantMessage({
          roleId: request.roleId,
          author: roleRow?.name ?? request.roleId,
          body: finalText,
          audience: request.visibility,
          conversationId: request.conversationId ?? undefined,
          agentRequestId: request.id,
          sessionId: activeSession.id,
          turnId: `agy-turn-${context.runId}`,
          itemId: `agy-msg-${randomUUID()}`,
          attempt: context.attempt,
        });
        resultMessageId = msg.id;
      }

      if (activeSession) {
        providerStore.recordAttemptTerminal({
          jobId: context.jobId,
          attempt: context.attempt,
          state,
          resultMessageId,
          lastItemId: resultMessageId,
          unknownReason: state === "interrupted_unknown" ? endReason : null,
          actualProvider: request.provider ?? AGY_DEFAULT_PROVIDER,
          actualModel: observedActualModel ?? "unknown",
          actualEffort: request.effort ? (observedActualEffort ?? "unknown") : null,
        });
      }

      return {
        state,
        exitCode,
        stdout: stdoutAcc,
        stderr: stderrAcc,
        endReason,
      };
    })();

    return {
      sessionId: activeSession?.id ?? existingSession?.id ?? `agy-pending-${context.runId}`,
      pid: child.pid,
      finished,
      cancel: runCancel,
      probe: async () => ({
        running: pidAlive(child.pid),
        identityConfirmed: sawInit,
      }),
    };
  }

  async close(): Promise<void> {
    this.probe?.controller.abort();
    this.probe = undefined;
    this.checkedStamp = undefined;
    const cancels = Array.from(this.activeCancels.values());
    await Promise.all(cancels.map((fn) => fn().catch(() => undefined)));
    for (const child of Array.from(this.activeChildren)) {
      if (child.pid) {
        await killProcessTree(child.pid).catch(() => undefined);
      }
    }
    this.activeChildren.clear();
    this.activeCancels.clear();
  }
}
