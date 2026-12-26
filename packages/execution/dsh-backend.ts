import { DshAccess, type DshConnection } from "./dsh-access.ts";
import type { ModelApiProbeResult } from "./backend-probe.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import { pathEqualsCaseAware } from "./codex-protocol.ts";
import { ProviderStore } from "./provider-store.ts";
import { DEFAULT_DSH_EFFORT, DEFAULT_DSH_MODEL, DEFAULT_DSH_PROVIDER } from "./role-backends.ts";
import type { Backend, BackendContext, BackendHandle, BackendResult, QueueJob } from "./run-queue.ts";

export const DSH_BACKEND_ID = "deepseek-harness";
export const DSH_BACKEND_VERSION = "0.2.2-rc.5-adapter.1";
export const EXPECTED_DSH_VERSION = "0.2.2-rc.5";
// The CLI entry from the release pinned in dsh-runtime/package-lock.json.
const EXPECTED_DSH_BIN_SHA256 = "36f86742e0c3cc1c3b2dbaa6582ee00b0c37bc4f5a190f7531b5303bf3efb6d9";
const DSH_ENTRY = "node_modules/@deepseek-ai/dsh/lib/bin.js";
export const DEFAULT_DSH_SDK_ROOT =
  resolve(dirname(fileURLToPath(import.meta.url)), "dsh-runtime");
export const DEFAULT_DSH_BIN = join(DEFAULT_DSH_SDK_ROOT, DSH_ENTRY);
export const DEFAULT_DSH_PROFILE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "dsh-restricted.yml",
);
export const DEFAULT_DSH_CAPABILITY_WITNESS_MODULE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "dsh-session-capabilities.mjs",
);
export const DEFAULT_DSH_NATIVE_BINDING = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "dsh-native-binding.cjs",
);
export const EXPECTED_DSH_KOFFI_SHA256 =
  "eb0587c804bb76262968bf83028528da4dc2d4322f558845cce205c709e2ba20";

const REQUIRED_WITNESS_TOOLS = [
  "write",
  "edit",
  "apply_patch",
  "bash",
  "pwsh",
  "run_code",
  "spawn_agent",
] as const;

export const DEFAULT_DSH_REQUEST_TIMEOUT_MS = 15_000;
// A fresh role home initializes the SDK and native dependencies before the first RPC response.
export const DEFAULT_DSH_INITIALIZE_TIMEOUT_MS = 60_000;
export const DEFAULT_DSH_TURN_TIMEOUT_MS = 180_000;

export interface DshBackendOptions {
  executable?: string;
  dshBin?: string;
  connection?: () => DshConnection;
  access?: DshAccess;
  dshArgs?: string[];
  profilePath?: string;
  dshHomeRoot?: string;
  provider?: string;
  model?: string;
  effort?: string | null;
  requestTimeoutMs?: number;
  turnTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface DshRunTurnInput {
  roleId: string;
  roleKind: "implementation" | "review" | "discussion";
  cwd: string;
  prompt: string;
  sessionId?: string | null;
  resume?: boolean;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  timeoutMs?: number;
}

export interface DshRunTurnResult {
  status: "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted_unknown";
  sessionId: string | null;
  turnId: string | null;
  messageId: string | null;
  finalResponse: string;
  requestedProvider: string;
  requestedModel: string;
  requestedEffort: string | null;
  actualProvider: string;
  actualModel: string;
  actualEffort: string | null;
  visibleTools: string[];
  errorMessage?: string;
}

export interface DshBackendStatus {
  runtimeAvailable?: boolean;
  access?: ModelApiProbeResult;
  backend: typeof DSH_BACKEND_ID;
  available: boolean;
  version: string | null;
  provider: string;
  model: string;
  effort: string | null;
  profilePath: string;
  reason?: string;
}

const SCRUBBED_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "PA_TEST_SECRET_TOKEN",
  "PA_SESSION_TOKEN",
  "DEEPSEEK_BASE_URL",
  "DEEPSEEK_API_BASE_URL",
  "DEEPSEEK_API_KEY",
]);

function buildScrubbedDshEnv(
  roleHome: string,
  witnessPath: string,
  overrideEnv?: NodeJS.ProcessEnv,
  koffiBinding?: { nativePath: string; version: string; sha256: string } | null,
): NodeJS.ProcessEnv {
  const base = overrideEnv ?? process.env;
  const appData = join(roleHome, "appdata");
  const localAppData = join(roleHome, "localappdata");
  const tmpDir = join(roleHome, "tmp");
  mkdirSync(appData, { recursive: true });
  mkdirSync(localAppData, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (SCRUBBED_ENV_KEYS.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  out.DSH_HOME = roleHome;
  out.HOME = roleHome;
  out.USERPROFILE = roleHome;
  out.APPDATA = appData;
  out.LOCALAPPDATA = localAppData;
  out.TMP = tmpDir;
  out.TEMP = tmpDir;
  out.PA_DSH_CAPABILITY_WITNESS_PATH = witnessPath;
  if (koffiBinding) {
    out.PA_DSH_KOFFI_NATIVE_PATH = koffiBinding.nativePath;
    out.PA_DSH_KOFFI_VERSION = koffiBinding.version;
    out.PA_DSH_KOFFI_SHA256 = koffiBinding.sha256;
  }
  return out;
}

function validateRestrictedProfile(profilePath: string): { ok: true } | { ok: false; reason: string } {
  if (!existsSync(profilePath)) {
    return { ok: false, reason: `restricted DSH profile missing: ${profilePath}` };
  }
  if (!existsSync(DEFAULT_DSH_CAPABILITY_WITNESS_MODULE)) {
    return { ok: false, reason: `DSH capability witness module missing: ${DEFAULT_DSH_CAPABILITY_WITNESS_MODULE}` };
  }
  const text = readFileSync(profilePath, "utf8");
  if (/audit-observer/i.test(text)) {
    return { ok: false, reason: "production DSH restricted profile must not include audit-observer" };
  }
  if (!/mode:\s*read-only/i.test(text)) {
    return { ok: false, reason: "production DSH restricted profile must enforce mode: read-only" };
  }
  if (!/dsh-session-capabilities\.mjs/i.test(text)) {
    return { ok: false, reason: "production DSH restricted profile must load dsh-session-capabilities.mjs" };
  }
  return { ok: true };
}

function verifyCapabilityWitness(
  witnessPath: string,
  expected: { sessionId: string; cwd: string },
): { ok: true } | { ok: false; reason: string } {
  if (!existsSync(witnessPath)) {
    return { ok: false, reason: "DSH read-only capability witness missing before prompt" };
  }
  let parsed: {
    names?: unknown;
    calls?: Record<string, unknown>;
    policy?: { mode?: unknown; workspaceRoot?: unknown; sessionId?: unknown };
  };
  try {
    parsed = JSON.parse(readFileSync(witnessPath, "utf8")) as typeof parsed;
  } catch (err) {
    return {
      ok: false,
      reason: `DSH read-only capability witness unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!parsed.policy || typeof parsed.policy !== "object" || Array.isArray(parsed.policy)) {
    return {
      ok: false,
      reason: "DSH capability witness missing required 'policy' object",
    };
  }
  if (typeof parsed.policy.sessionId !== "string" || !parsed.policy.sessionId.trim()) {
    return {
      ok: false,
      reason: `DSH capability witness missing non-empty string policy.sessionId (got ${JSON.stringify(parsed.policy.sessionId ?? null)})`,
    };
  }
  if (parsed.policy.sessionId !== expected.sessionId) {
    return {
      ok: false,
      reason: `DSH capability witness policy.sessionId mismatch: expected '${expected.sessionId}', got '${parsed.policy.sessionId}'`,
    };
  }
  if (typeof parsed.policy.workspaceRoot !== "string" || !parsed.policy.workspaceRoot.trim()) {
    return {
      ok: false,
      reason: `DSH capability witness missing non-empty string policy.workspaceRoot (got ${JSON.stringify(parsed.policy.workspaceRoot ?? null)})`,
    };
  }
  if (!pathEqualsCaseAware(parsed.policy.workspaceRoot, expected.cwd)) {
    return {
      ok: false,
      reason: `DSH capability witness policy.workspaceRoot mismatch: expected '${expected.cwd}', got '${parsed.policy.workspaceRoot}'`,
    };
  }
  if (parsed.policy.mode !== "read-only") {
    return {
      ok: false,
      reason: `DSH restricted session policy mode is '${String(parsed.policy.mode ?? "missing")}', expected 'read-only'`,
    };
  }
  if (!Array.isArray(parsed.names) || parsed.names.length > 0) {
    return {
      ok: false,
      reason: `DSH restricted session exposed tools: ${JSON.stringify(parsed.names ?? null)}`,
    };
  }
  if (!parsed.calls || typeof parsed.calls !== "object" || Array.isArray(parsed.calls)) {
    return {
      ok: false,
      reason: "DSH capability witness missing required 'calls' tool matrix",
    };
  }
  for (const tool of REQUIRED_WITNESS_TOOLS) {
    const flags = parsed.calls[tool];
    if (!Array.isArray(flags) || flags.length !== 2) {
      return {
        ok: false,
        reason: `DSH capability witness incomplete for tool '${tool}': expected 2 boolean flags`,
      };
    }
    if (typeof flags[0] !== "boolean" || typeof flags[1] !== "boolean") {
      return {
        ok: false,
        reason: `DSH capability witness non-boolean flag for tool '${tool}': ${JSON.stringify(flags)}`,
      };
    }
    if (flags[0] !== false || flags[1] !== false) {
      return { ok: false, reason: `DSH restricted session resolved forbidden tool '${tool}'` };
    }
  }
  return { ok: true };
}

interface DshRuntimeProbeResult {
  ok: boolean;
  unchecked?: true;
  version: string | null;
  reason?: string;
  koffiBinding: { nativePath: string; version: string; sha256: string } | null;
}

const dshRuntimeProbeCache = new Map<string, DshRuntimeProbeResult>();
// Only passive capability reads may reuse this fingerprint. Actual probes and
// launches always hash the installed native module again.
const inspectedNativeFiles = new Map<string, { stamp: string; digest: string }>();

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toLowerCase();
}

// Do not search PATH, execute npm, or infer an installation from the open project.
export function resolveDshBin(env: NodeJS.ProcessEnv, localBin = DEFAULT_DSH_BIN): string {
  if (existsSync(localBin) || process.platform !== "win32") return localBin;
  for (const prefix of [env.NPM_CONFIG_PREFIX ?? env.npm_config_prefix, env.APPDATA && join(env.APPDATA, "npm")]) {
    if (!prefix || !isAbsolute(prefix) || !/^[a-z]:[\\/]/i.test(prefix)) continue;
    const bin = join(prefix, DSH_ENTRY);
    if (existsSync(bin)) return bin;
  }
  return localBin;
}

function matchesLockedEntry(binPath: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(resolve(dirname(binPath), "../package.json"), "utf8"));
    return pkg.name === "@deepseek-ai/dsh" && pkg.version === EXPECTED_DSH_VERSION &&
      pkg.bin?.dsh === "lib/bin.js" && sha256File(binPath) === EXPECTED_DSH_BIN_SHA256;
  } catch {
    return false;
  }
}

function resolveLockedKoffiBinding(
  binPath: string,
  mode: "probe" | "inspect",
): { ok: true; nativePath: string; version: string; sha256: string; koffiDir: string } | { ok: false; reason: string } | null {
  // npm global installs nest dependencies in the scoped package. npm ci hoists them.
  const packageDir = dirname(dirname(binPath));
  const sdkNodeModules = [join(packageDir, "node_modules"), resolve(packageDir, "../..")]
    .find(dir => existsSync(join(dir, "koffi", "package.json")));
  if (!sdkNodeModules) {
    return { ok: false, reason: `DSH koffi dependency missing near ${binPath}` };
  }
  const koffiDir = join(sdkNodeModules, "koffi");
  const koffiPkgPath = join(koffiDir, "package.json");
  let koffiVersion = "";
  try {
    const pkg = JSON.parse(readFileSync(koffiPkgPath, "utf8")) as { version?: unknown };
    koffiVersion = typeof pkg.version === "string" ? pkg.version.trim() : "";
  } catch {
    return { ok: false, reason: `DSH koffi package.json unreadable: ${koffiPkgPath}` };
  }
  if (koffiVersion !== "3.1.1") {
    return { ok: false, reason: "DSH Koffi version mismatch" };
  }

  const platformPkg = `koffi-${process.platform}-${process.arch}`;
  const triplet = `${process.platform}_${process.arch}`;
  const candidates = [
    join(sdkNodeModules, "@koromix", platformPkg, triplet, "koffi.node"),
    join(sdkNodeModules, "koffi", "build", "koffi", triplet, "koffi.node"),
  ];
  const mismatchedHashes: string[] = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) continue;
      const stamp = [stat.size, stat.mtimeMs, stat.ctimeMs].join("|");
      const known = inspectedNativeFiles.get(candidate);
      if (mode === "inspect" && known?.stamp !== stamp) return null;
      const actualSha256 = mode === "inspect" ? known!.digest : sha256File(candidate);
      if (mode === "probe") inspectedNativeFiles.set(candidate, { stamp, digest: actualSha256 });
      if (actualSha256 === EXPECTED_DSH_KOFFI_SHA256) {
        return { ok: true, nativePath: candidate, version: koffiVersion, sha256: actualSha256, koffiDir };
      }
      mismatchedHashes.push(`${candidate} (${actualSha256.slice(0, 12)})`);
    } catch {
      /* ignore unreadable candidate */
    }
  }
  return {
    ok: false,
    reason:
      mismatchedHashes.length > 0
        ? `DSH native Koffi SHA-256 mismatch (expected ${EXPECTED_DSH_KOFFI_SHA256.slice(0, 12)}): ${mismatchedHashes.join(", ")}`
        : `DSH native Koffi binary (${platformPkg}/${triplet}/koffi.node) missing`,
  };
}

function probeDshRuntime(executable: string, binPath: string, mode: "probe" | "inspect" = "probe"): DshRuntimeProbeResult {
  if (!existsSync(executable)) {
    return { ok: false, version: null, reason: `Node runtime missing: ${executable}`, koffiBinding: null };
  }
  if (!existsSync(binPath) || !matchesLockedEntry(binPath)) {
    return { ok: false, version: null, reason: "DSH package or entry missing or invalid", koffiBinding: null };
  }
  let binMtime = 0;
  try {
    const st = statSync(binPath);
    if (!st.isFile()) {
      return { ok: false, version: null, reason: `DSH runtime entry is not a file: ${binPath}`, koffiBinding: null };
    }
    binMtime = st.mtimeMs;
  } catch {
    return { ok: false, version: null, reason: `DSH runtime entry unreadable: ${binPath}`, koffiBinding: null };
  }
  if (!existsSync(DEFAULT_DSH_NATIVE_BINDING)) {
    return {
      ok: false,
      version: null,
      reason: `DSH native binding loader missing: ${DEFAULT_DSH_NATIVE_BINDING}`,
      koffiBinding: null,
    };
  }
  const koffiCheck = resolveLockedKoffiBinding(binPath, mode);
  if (!koffiCheck) return { ok: false, unchecked: true, version: EXPECTED_DSH_VERSION, koffiBinding: null };
  if (!koffiCheck.ok) {
    return { ok: false, version: null, reason: koffiCheck.reason, koffiBinding: null };
  }

  const cacheKey = `${executable}|${resolve(binPath)}|${binMtime}|${koffiCheck.nativePath}|${koffiCheck.version}`;
  const cached = dshRuntimeProbeCache.get(cacheKey);
  if (cached) return cached;
  // Refreshing capabilities (including after an API key change) must not run
  // a user-installed CLI. Only an explicit check or a DSH turn may do that.
  if (mode === "inspect") {
    return { ok: false, unchecked: true, version: EXPECTED_DSH_VERSION, koffiBinding: null };
  }

  const verProbe = spawnSync(executable, [binPath, "--version"], {
    timeout: 5000,
    encoding: "utf8",
    windowsHide: true,
  });
  if (verProbe.error || verProbe.status !== 0) {
    const detail = verProbe.error
      ? verProbe.error.message
      : (verProbe.stderr || verProbe.stdout || `exit ${verProbe.status}`).trim().slice(0, 200);
    const res: DshRuntimeProbeResult = {
      ok: false,
      version: null,
      reason: `DSH entry probe failed: ${detail}`,
      koffiBinding: null,
    };
    dshRuntimeProbeCache.set(cacheKey, res);
    return res;
  }
  const reportedVersion = String(verProbe.stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (reportedVersion !== EXPECTED_DSH_VERSION) {
    const res: DshRuntimeProbeResult = {
      ok: false,
      version: reportedVersion || null,
      reason: `DSH version mismatch: expected ${EXPECTED_DSH_VERSION}, got '${reportedVersion || "unknown"}'`,
      koffiBinding: null,
    };
    dshRuntimeProbeCache.set(cacheKey, res);
    return res;
  }

  const koffiProbe = spawnSync(
    executable,
    [
      "-r",
      DEFAULT_DSH_NATIVE_BINDING,
      "-e",
      `const k = require(${JSON.stringify(koffiCheck.koffiDir)}); if (!k || typeof k.load !== "function") process.exit(2);`,
    ],
    {
      timeout: 5000,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        PA_DSH_KOFFI_NATIVE_PATH: koffiCheck.nativePath,
        PA_DSH_KOFFI_VERSION: koffiCheck.version,
        PA_DSH_KOFFI_SHA256: koffiCheck.sha256,
      },
    },
  );
  if (koffiProbe.error || koffiProbe.status !== 0) {
    const detail = koffiProbe.error
      ? koffiProbe.error.message
      : (koffiProbe.stderr || koffiProbe.stdout || `exit ${koffiProbe.status}`).trim().slice(0, 200);
    const res: DshRuntimeProbeResult = {
      ok: false,
      version: reportedVersion,
      reason: `DSH native Koffi load failed: ${detail}`,
      koffiBinding: null,
    };
    dshRuntimeProbeCache.set(cacheKey, res);
    return res;
  }

  const okRes: DshRuntimeProbeResult = {
    ok: true,
    version: reportedVersion,
    koffiBinding: { nativePath: koffiCheck.nativePath, version: koffiCheck.version, sha256: koffiCheck.sha256 },
  };
  dshRuntimeProbeCache.set(cacheKey, okRes);
  return okRes;
}

function sanitizeDshErrorDiagnostic(raw: string): string {
  const redacted = raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(api[\s_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*[^\s,;}"']+/gi, "$1=[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  if (redacted.length <= 400) return redacted;
  return `${redacted.slice(0, 397)}...`;
}

function extractDshTurnEndError(
  reason: Record<string, unknown> | undefined,
  dataObj: Record<string, unknown>,
): string | null {
  const kind = typeof reason?.kind === "string" ? reason.kind.trim().toLowerCase() : "";
  if (kind === "aborted") return null;
  const reasonErrorObj =
    reason?.error && typeof reason.error === "object" && !Array.isArray(reason.error)
      ? (reason.error as Record<string, unknown>)
      : undefined;
  const dataErrorObj =
    dataObj.error && typeof dataObj.error === "object" && !Array.isArray(dataObj.error)
      ? (dataObj.error as Record<string, unknown>)
      : undefined;
  const errObj = reasonErrorObj ?? dataErrorObj;
  const rawStringErr =
    typeof reason?.error === "string" && reason.error.trim()
      ? reason.error.trim()
      : typeof dataObj.error === "string" && dataObj.error.trim()
        ? dataObj.error.trim()
        : "";
  const isError = kind === "error" || kind === "failed" || Boolean(errObj) || rawStringErr.length > 0;
  if (!isError) return null;

  const codeCandidate = errObj?.code ?? reason?.code ?? dataObj.code;
  const code =
    typeof codeCandidate === "string" && codeCandidate.trim()
      ? codeCandidate.trim()
      : typeof codeCandidate === "number" && Number.isFinite(codeCandidate)
        ? String(codeCandidate)
        : "";
  const msgCandidate = errObj?.message ?? reason?.message ?? dataObj.message ?? rawStringErr;
  const msg = typeof msgCandidate === "string" ? msgCandidate.trim() : "";

  const detail =
    code && msg
      ? `DSH turn failed (${code}): ${msg}`
      : msg
        ? `DSH turn failed: ${msg}`
        : code
          ? `DSH turn failed (${code})`
          : "DSH turn failed with native turn/end error";
  return sanitizeDshErrorDiagnostic(detail);
}

export class DshBackend {
  readonly options: DshBackendOptions;
  private readonly access: DshAccess;
  private activeChild: ChildProcess | null = null;
  private activeRoleId: string | null = null;
  private closed = false;

  constructor(options: DshBackendOptions = {}) {
    this.options = options;
    this.access = options.access ?? new DshAccess();
  }

  private connection(): DshConnection {
    const env = this.options.env ?? process.env;
    return this.options.connection?.() ?? {
      apiKey: env.DEEPSEEK_API_KEY, baseUrl: env.DEEPSEEK_BASE_URL ?? env.DEEPSEEK_API_BASE_URL,
    };
  }

  async check(force = false, conn = this.connection()): Promise<ModelApiProbeResult> {
    const runtime = this.getRuntimeStatus();
    if (!runtime.available) return { ok: false, status: "error", latencyMs: 0, reason: runtime.reason };
    // Alternative launchers are injected by the isolated protocol tests.
    if (this.options.dshArgs?.length && !this.options.connection) {
      return this.launcherAccess(runtime.model);
    }
    return this.access.check(conn, force);
  }

  private launcherAccess(model: string): ModelApiProbeResult {
    return { ok: true, status: "ready", latencyMs: 0, sampleModels: [...new Set([model, "deepseek-v4-flash"])] };
  }

  getStatus(): DshBackendStatus {
    const runtime = this.getRuntimeStatus("inspect");
    if (!runtime.available) return runtime;
    const access = this.options.dshArgs?.length && !this.options.connection
      ? this.launcherAccess(runtime.model) : this.access.current(this.connection());
    return { ...runtime, runtimeAvailable: true, available: access?.ok === true, access,
      model: this.options.model ?? access?.sampleModels?.[0] ?? runtime.model,
      reason: access?.ok ? undefined : access?.reason ?? "请先探测 DeepSeek Harness，验证凭据与模型" };
  }

  getRuntimeStatus(mode: "probe" | "inspect" = "probe"): DshBackendStatus {
    const profilePath = resolve(this.options.profilePath ?? DEFAULT_DSH_PROFILE_PATH);
    const profileCheck = validateRestrictedProfile(profilePath);
    const hasCustomArgs = Array.isArray(this.options.dshArgs) && this.options.dshArgs.length > 0;
    const executable = this.options.executable ?? process.execPath;

    if (hasCustomArgs) {
      return {
        backend: DSH_BACKEND_ID,
        available: profileCheck.ok,
        version: profileCheck.ok ? EXPECTED_DSH_VERSION : null,
        provider: this.options.provider ?? DEFAULT_DSH_PROVIDER,
        model: this.options.model ?? DEFAULT_DSH_MODEL,
        effort: this.options.effort === undefined ? DEFAULT_DSH_EFFORT : this.options.effort,
        profilePath,
        ...(!profileCheck.ok ? { reason: profileCheck.reason } : {}),
      };
    }

    const binPath = this.options.dshBin ?? resolveDshBin(this.options.env ?? process.env);
    const probe = probeDshRuntime(executable, binPath, mode);
    const reason = !profileCheck.ok ? "DeepSeek Harness 的只读配置不可用，请检查应用文件。"
      : probe.ok ? undefined
      : probe.unchecked ? "请先探测 DeepSeek Harness。"
      : !existsSync(binPath) ? "DeepSeek Harness 是可选组件。仅使用 DeepSeek API 时无需安装。"
      : "DeepSeek Harness 校验未通过，请按应用附带的锁文件重新安装。";

    return {
      backend: DSH_BACKEND_ID,
      available: profileCheck.ok && probe.ok,
      ...(profileCheck.ok && probe.unchecked ? { runtimeAvailable: true } : {}),
      version: probe.version,
      provider: this.options.provider ?? DEFAULT_DSH_PROVIDER,
      model: this.options.model ?? DEFAULT_DSH_MODEL,
      effort: this.options.effort === undefined ? DEFAULT_DSH_EFFORT : this.options.effort,
      profilePath,
      ...(reason ? { reason } : {}),
    };
  }

  async cancelActiveTurn(roleId?: string): Promise<{ exited: boolean }> {
    const child = this.activeChild;
    if (!child || (roleId && this.activeRoleId !== roleId)) {
      return { exited: true };
    }
    return await this.terminateChild(child);
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.activeChild;
    if (child) {
      await this.terminateChild(child);
    }
  }

  private async terminateChild(child: ChildProcess): Promise<{ exited: boolean }> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return { exited: true };
    }
    const waitExit = (ms: number) =>
      new Promise<boolean>((resolvePromise) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolvePromise(true);
          return;
        }
        const onExit = () => {
          clearTimeout(timer);
          resolvePromise(true);
        };
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          resolvePromise(false);
        }, ms);
        child.once("exit", onExit);
      });

    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    if (await waitExit(1500)) {
      return { exited: true };
    }
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    const exited = await waitExit(2500);
    return { exited };
  }

  async runTurn(input: DshRunTurnInput): Promise<DshRunTurnResult> {
    const conn = this.connection();
    const checked = await this.check(false, conn);
    const requestedProvider = input.provider ?? this.options.provider ?? DEFAULT_DSH_PROVIDER;
    const requestedModel = input.model ?? this.options.model ?? checked.sampleModels?.[0] ?? DEFAULT_DSH_MODEL;
    const requestedEffort =
      input.effort !== undefined
        ? input.effort
        : this.options.effort !== undefined
          ? this.options.effort
          : DEFAULT_DSH_EFFORT;

    const status = this.getStatus();
    const executable = this.options.executable ?? process.execPath;
    const hasCustomArgs = Boolean(this.options.dshArgs?.length);
    const binPath = this.options.dshBin ?? resolveDshBin(this.options.env ?? process.env);
    const koffiBinding = hasCustomArgs || !status.available || !checked.ok
      ? null : probeDshRuntime(executable, binPath).koffiBinding;
    const missingModel = checked.ok && !this.options.dshArgs?.length && !checked.sampleModels?.includes(requestedModel);
    if (!status.available || !checked.ok || missingModel || (!hasCustomArgs && !koffiBinding)) {
      return {
        status: "failed",
        sessionId: input.sessionId ?? null,
        turnId: null,
        messageId: null,
        finalResponse: "",
        requestedProvider,
        requestedModel,
        requestedEffort,
        actualProvider: "unknown",
        actualModel: "unknown",
        actualEffort: "unknown",
        visibleTools: [],
        errorMessage: missingModel ? `DeepSeek 账号未列出模型 ${requestedModel}，请重新选择模型` :
          checked.reason ?? status.reason ?? "DSH backend is unavailable",
      };
    }
    if (this.closed) {
      return {
        status: "failed",
        sessionId: input.sessionId ?? null,
        turnId: null,
        messageId: null,
        finalResponse: "",
        requestedProvider,
        requestedModel,
        requestedEffort,
        actualProvider: "unknown",
        actualModel: "unknown",
        actualEffort: "unknown",
        visibleTools: [],
        errorMessage: "DSH backend is closed",
      };
    }

    const dshHomeRoot = this.options.dshHomeRoot ?? join(dirname(input.cwd), ".dsh-homes");
    const roleHome = resolve(dshHomeRoot, input.roleId);
    mkdirSync(roleHome, { recursive: true });
    const witnessPath = join(roleHome, `cap-witness-${randomUUID()}.json`);
    rmSync(witnessPath, { force: true });

    const profilePath = status.profilePath;
    const spawnArgs = hasCustomArgs
      ? [...this.options.dshArgs!, "--profile", "sdk", "--patch", profilePath]
      // A 250ms family switch can discard a working IPv4 handshake on dual-stack
      // networks where the IPv6 route stalls. Preserve fallback, scoped to this SDK.
      : ["--dns-result-order=ipv4first", "--network-family-autoselection-attempt-timeout=3000",
        "-r", DEFAULT_DSH_NATIVE_BINDING, binPath, "--profile", "sdk", "--patch", profilePath];

    const childEnv = buildScrubbedDshEnv(roleHome, witnessPath, this.options.env, koffiBinding);
    if (conn.apiKey && (!hasCustomArgs || this.options.connection)) childEnv.DEEPSEEK_API_KEY = conn.apiKey.trim();
    const child = spawn(executable, spawnArgs, {
      cwd: input.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.activeChild = child;
    this.activeRoleId = input.roleId;

    let stdoutBuf = "";
    let stderrTail = "";
    const pending = new Map<
      string,
      { resolve: (v: unknown) => void; reject: (err: Error) => void }
    >();
    const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    let notifyWaiter: (() => void) | null = null;
    let processExited = false;
    let exitCode: number | null = null;

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
    });

    child.on("exit", (code) => {
      processExited = true;
      exitCode = code;
      for (const [, waiter] of pending) {
        waiter.reject(new Error(`DSH runtime exited unexpectedly (code=${String(code)})`));
      }
      pending.clear();
      notifyWaiter?.();
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      for (;;) {
        const nl = stdoutBuf.indexOf("\n");
        if (nl < 0) break;
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof msg.id === "string" && !msg.method) {
          const waiter = pending.get(msg.id);
          if (waiter) {
            pending.delete(msg.id);
            if (msg.error && typeof msg.error === "object") {
              const errObj = msg.error as Record<string, unknown>;
              waiter.reject(new Error(String(errObj.message ?? "DSH JSON-RPC error")));
            } else {
              waiter.resolve(msg.result);
            }
          }
        } else if (typeof msg.method === "string") {
          notifications.push({
            method: msg.method,
            params: (msg.params && typeof msg.params === "object"
              ? msg.params
              : {}) as Record<string, unknown>,
          });
          notifyWaiter?.();
        }
      }
    });

    const requestTimeoutMs = this.options.requestTimeoutMs ?? DEFAULT_DSH_REQUEST_TIMEOUT_MS;
    const sendRequest = (method: string, params: Record<string, unknown>, timeoutMs = requestTimeoutMs) =>
      new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
        if (processExited || !child.stdin?.writable) {
          rejectPromise(new Error("DSH runtime is not running"));
          return;
        }
        const id = `req_${randomUUID().replaceAll("-", "")}`;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolvePromise((v && typeof v === "object" ? v : {}) as Record<string, unknown>);
          },
          reject: (err) => {
            clearTimeout(timer);
            rejectPromise(err);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    const sessionId = input.sessionId ?? `session-${randomUUID().replaceAll("-", "")}`;
    const turnTimeoutMs = input.timeoutMs ?? this.options.turnTimeoutMs ?? DEFAULT_DSH_TURN_TIMEOUT_MS;

    let actualProvider = "unknown";
    let actualModel = "unknown";
    let actualEffort: string | null = requestedEffort ? "unknown" : null;
    let visibleTools: string[] = [];
    let messageId: string | null = null;
    let turnId: string | null = null;
    let finalResponse = "";

    try {
      const initRes = await sendRequest("initialize", {
        cwd: input.cwd,
        provider: requestedProvider,
        model: requestedModel,
        ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
      }, this.options.requestTimeoutMs ?? DEFAULT_DSH_INITIALIZE_TIMEOUT_MS);
      if (Array.isArray(initRes.visibleTools)) {
        visibleTools = initRes.visibleTools.map(String);
      }

      if (input.resume ?? Boolean(input.sessionId)) {
        const resumeRes = await sendRequest("session/resume", { sessionId });
        if (typeof resumeRes.sessionId === "string" && resumeRes.sessionId !== sessionId) {
          throw new Error(`DSH session/resume ID mismatch: expected ${sessionId}, got ${resumeRes.sessionId}`);
        }
      }

      const wdRes = await sendRequest("session/working-directory/get", { sessionId });
      if (typeof wdRes.sessionId === "string" && wdRes.sessionId !== sessionId) {
        throw new Error(`DSH session/working-directory/get ID mismatch: expected ${sessionId}, got ${wdRes.sessionId}`);
      }
      const effectiveCwd = typeof wdRes.cwd === "string" ? wdRes.cwd : "";
      if (!effectiveCwd || !pathEqualsCaseAware(effectiveCwd, input.cwd)) {
        throw new Error(`DSH working directory mismatch: expected ${input.cwd}, got ${effectiveCwd}`);
      }

      const witnessCheck = verifyCapabilityWitness(witnessPath, { sessionId, cwd: input.cwd });
      if (!witnessCheck.ok) {
        throw new Error(witnessCheck.reason);
      }

      const promptRes = await sendRequest("session/prompt", {
        sessionId,
        contentBlocks: [{ type: "text", text: input.prompt }],
      });
      messageId = typeof promptRes.messageId === "string" ? promptRes.messageId : null;
      turnId = messageId;

      const deadline = Date.now() + turnTimeoutMs;
      let receivedReceipt = false;
      let sawIdle = false;
      let currentRuntimeTurnId: string | null = null;
      const observedProviders = new Set<string>();
      const observedModels = new Set<string>();
      const observedEfforts = new Set<string>();
      const recordObserved = (set: Set<string>, val: unknown) => {
        if (typeof val === "string" && val.trim()) {
          set.add(val.trim());
        }
      };
      const resolveObserved = (set: Set<string>, fallback: string | null): string | null =>
        set.size === 1 ? Array.from(set)[0]! : fallback;
      const readIdToken = (val: unknown): string | null => {
        if (typeof val === "string" && val.trim()) return val.trim();
        if (typeof val === "number" && Number.isFinite(val)) return String(val);
        return null;
      };
      const eventMatchesCurrentTurn = (
        p: Record<string, unknown>,
        ev: Record<string, unknown>,
        dataObj: Record<string, unknown>,
      ): boolean => {
        const msgObj =
          dataObj.message && typeof dataObj.message === "object"
            ? (dataObj.message as Record<string, unknown>)
            : undefined;
        const headerObj =
          dataObj.header && typeof dataObj.header === "object"
            ? (dataObj.header as Record<string, unknown>)
            : undefined;
        const msgCandidates = [
          readIdToken(p.messageId),
          readIdToken(ev.messageId),
          readIdToken(dataObj.messageId),
          readIdToken(dataObj.promptMessageId),
          readIdToken(dataObj.requestId),
          readIdToken(headerObj?.messageId),
          readIdToken(msgObj?.replyToMessageId),
        ].filter((x): x is string => x !== null);
        if (msgCandidates.some((id) => id !== messageId)) {
          return false;
        }
        const turnCandidates = [
          readIdToken(p.turnId),
          readIdToken(ev.turnId),
          readIdToken(ev.turn),
          readIdToken(dataObj.turnId),
          readIdToken(dataObj.turn),
          readIdToken(headerObj?.turnId),
          readIdToken(headerObj?.turn),
        ].filter((x): x is string => x !== null);
        for (const evTurn of turnCandidates) {
          if (currentRuntimeTurnId !== null) {
            if (evTurn !== currentRuntimeTurnId) return false;
          } else if (evTurn !== messageId) {
            return false;
          }
        }
        return true;
      };

      while (!sawIdle) {
        while (notifications.length > 0) {
          const n = notifications.shift()!;
          const p = n.params;
          if (n.method === "session.event" && p.sessionId === sessionId) {
            const ev = (p.event && typeof p.event === "object" ? p.event : {}) as Record<string, unknown>;
            const dataObj = (ev.data && typeof ev.data === "object" ? ev.data : {}) as Record<string, unknown>;
            if (ev.type === "agent/inbox/spliced" && ev.data && typeof ev.data === "object") {
              const inserted = dataObj.inserted;
              if (Array.isArray(inserted) && inserted.some((m) => (m as Record<string, unknown>)?.id === messageId)) {
                receivedReceipt = true;
              }
            } else if (receivedReceipt && ev.type === "turn/start" && ev.data && typeof ev.data === "object") {
              const msgToken = readIdToken(dataObj.messageId ?? ev.messageId ?? p.messageId);
              const rawTurnVal = dataObj.turnId ?? dataObj.turn ?? ev.turnId ?? ev.turn ?? p.turnId;
              const startedTurn = readIdToken(rawTurnVal);
              if (startedTurn) {
                const isExplicitCurrentMessage = msgToken === messageId || startedTurn === messageId;
                const isInitialNumericLoopTurn =
                  currentRuntimeTurnId === null && !msgToken && typeof rawTurnVal === "number";
                if (isExplicitCurrentMessage || isInitialNumericLoopTurn) {
                  currentRuntimeTurnId = startedTurn;
                }
              }
            } else if (receivedReceipt && ev.type === "request/header" && ev.data && typeof ev.data === "object") {
              if (!eventMatchesCurrentTurn(p, ev, dataObj)) continue;
              const header = dataObj.header as Record<string, unknown> | undefined;
              const cfg = (header?.config && typeof header.config === "object"
                ? header.config
                : undefined) as Record<string, unknown> | undefined;
              recordObserved(observedProviders, cfg?.provider);
              recordObserved(observedModels, cfg?.model);
              recordObserved(observedEfforts, cfg?.reasoningEffort ?? cfg?.effort);
            } else if (receivedReceipt && ev.type === "request/context" && ev.data && typeof ev.data === "object") {
              if (!eventMatchesCurrentTurn(p, ev, dataObj)) continue;
              recordObserved(observedProviders, dataObj.provider);
              recordObserved(observedModels, dataObj.model);
              recordObserved(observedEfforts, dataObj.reasoningEffort ?? dataObj.effort);
            } else if (receivedReceipt && ev.type === "assistant/message" && ev.data && typeof ev.data === "object") {
              if (!eventMatchesCurrentTurn(p, ev, dataObj)) continue;
              const message = dataObj.message as Record<string, unknown> | undefined;
              const source = (message?.source && typeof message.source === "object"
                ? message.source
                : undefined) as Record<string, unknown> | undefined;
              const content = Array.isArray(message?.content) ? message!.content : [];
              finalResponse = content
                .filter((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "text")
                .map((b) => String((b as Record<string, unknown>).text ?? ""))
                .join("");
              recordObserved(observedProviders, source?.provider ?? message?.provider);
              recordObserved(observedModels, source?.model ?? message?.model);
              recordObserved(
                observedEfforts,
                source?.reasoningEffort ?? source?.effort ?? message?.reasoningEffort ?? message?.effort,
              );
            } else if (receivedReceipt && ev.type === "turn/end" && ev.data && typeof ev.data === "object") {
              if (!eventMatchesCurrentTurn(p, ev, dataObj)) continue;
              recordObserved(observedProviders, dataObj.provider);
              recordObserved(observedModels, dataObj.model);
              recordObserved(observedEfforts, dataObj.reasoningEffort ?? dataObj.effort);
              const reason = dataObj.reason as Record<string, unknown> | undefined;
              if (reason?.kind === "aborted") {
                await this.terminateChild(child);
                actualProvider = resolveObserved(observedProviders, "unknown")!;
                actualModel = resolveObserved(observedModels, "unknown")!;
                actualEffort = resolveObserved(observedEfforts, requestedEffort ? "unknown" : null);
                return {
                  status: "cancelled",
                  sessionId,
                  turnId,
                  messageId,
                  finalResponse,
                  requestedProvider,
                  requestedModel,
                  requestedEffort,
                  actualProvider,
                  actualModel,
                  actualEffort,
                  visibleTools,
                  errorMessage: "DSH turn aborted",
                };
              }
              const turnEndError = extractDshTurnEndError(reason, dataObj);
              if (turnEndError) {
                if (/\(AUTH\)|authentication fails|\b(?:401|403)\b/i.test(turnEndError)) {
                  const current = this.connection();
                  if (current.apiKey === conn.apiKey && current.baseUrl === conn.baseUrl) this.access.reject(conn);
                }
                await this.terminateChild(child);
                actualProvider = resolveObserved(observedProviders, "unknown")!;
                actualModel = resolveObserved(observedModels, "unknown")!;
                actualEffort = resolveObserved(observedEfforts, requestedEffort ? "unknown" : null);
                return {
                  status: "failed",
                  sessionId,
                  turnId,
                  messageId,
                  finalResponse: "",
                  requestedProvider,
                  requestedModel,
                  requestedEffort,
                  actualProvider,
                  actualModel,
                  actualEffort,
                  visibleTools,
                  errorMessage: turnEndError,
                };
              }
            }
          } else if (receivedReceipt && n.method === "session.status" && p.sessionId === sessionId && p.status === "idle") {
            sawIdle = true;
            break;
          }
        }
        if (sawIdle) break;
        if (processExited) {
          throw new Error(`DSH runtime exited during turn (code=${String(exitCode)}): ${stderrTail}`);
        }
        const rem = deadline - Date.now();
        if (rem <= 0) {
          const term = await this.terminateChild(child);
          actualProvider = resolveObserved(observedProviders, "unknown")!;
          actualModel = resolveObserved(observedModels, "unknown")!;
          actualEffort = resolveObserved(observedEfforts, requestedEffort ? "unknown" : null);
          return {
            status: term.exited ? "timed_out" : "interrupted_unknown",
            sessionId,
            turnId,
            messageId,
            finalResponse,
            requestedProvider,
            requestedModel,
            requestedEffort,
            actualProvider,
            actualModel,
            actualEffort,
            visibleTools,
            errorMessage: `DSH turn timed out after ${turnTimeoutMs}ms`,
          };
        }
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(() => {
            notifyWaiter = null;
            resolveWait();
          }, Math.min(rem, 250));
          notifyWaiter = () => {
            clearTimeout(timer);
            notifyWaiter = null;
            resolveWait();
          };
        });
      }

      actualProvider = resolveObserved(observedProviders, "unknown")!;
      actualModel = resolveObserved(observedModels, "unknown")!;
      actualEffort = resolveObserved(observedEfforts, requestedEffort ? "unknown" : null);

      try {
        await sendRequest("shutdown", {}, 1500);
      } catch {
        /* ignore shutdown timeout, terminateChild below ensures exit */
      }
      await this.terminateChild(child);

      return {
        status: "succeeded",
        sessionId,
        turnId,
        messageId,
        finalResponse,
        requestedProvider,
        requestedModel,
        requestedEffort,
        actualProvider,
        actualModel,
        actualEffort,
        visibleTools,
      };
    } catch (err) {
      const term = await this.terminateChild(child);
      return {
        status: term.exited ? "failed" : "interrupted_unknown",
        sessionId: input.sessionId ?? sessionId,
        turnId,
        messageId,
        finalResponse,
        requestedProvider,
        requestedModel,
        requestedEffort,
        actualProvider,
        actualModel,
        actualEffort,
        visibleTools,
        errorMessage: sanitizeDshErrorDiagnostic(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      if (this.activeChild === child) {
        this.activeChild = null;
        this.activeRoleId = null;
      }
    }
  }
}

export function createDshQueueBackend(workspace: WorkspaceStore, dshBackend: DshBackend): Backend {
  const providerStore = new ProviderStore(workspace);
  return {
    id: DSH_BACKEND_ID,
    version: DSH_BACKEND_VERSION,
    async start(context: BackendContext): Promise<BackendHandle> {
      let cancelRequested = false;
      let boundRoleId: string | undefined;

      const finish = (async (): Promise<BackendResult> => {
        const agentReqId = context.agentRequestId;
        if (!agentReqId) {
          return { state: "failed", exitCode: 1, endReason: "DSH queue job missing agentRequestId" };
        }
        const binding = await providerStore.verifyAgentRequestForExecution(agentReqId);
        const { request, session: existingSession, candidateSourcePath } = binding;
        boundRoleId = request.roleId;
        const role = workspace.getRole(request.roleId);
        const author = role?.name ?? request.roleId;

        const sessionId = existingSession?.threadId ?? `session-${randomUUID().replaceAll("-", "")}`;
        const activeSession = existingSession
          ? existingSession
          : providerStore.createSession({
              roleId: request.roleId,
              taskId: request.taskId,
              roundId: request.roundId,
              candidateId: request.candidateId,
              backend: DSH_BACKEND_ID,
              backendVersion: DSH_BACKEND_VERSION,
              threadId: sessionId,
              provider: request.provider ?? DEFAULT_DSH_PROVIDER,
              model: request.model,
              effort: request.effort,
              memberConfigVersion: request.memberConfigVersion,
              memberConfigFingerprint: request.memberConfigFingerprint,
              purpose: request.purpose,
              visibility: request.visibility,
              effectivePolicy: request.effectivePolicy,
            });

        providerStore.recordAttemptStart({
          jobId: context.jobId,
          runId: context.runId,
          attempt: context.attempt,
          agentRequestId: request.id,
          sessionId: activeSession.id,
          threadId: activeSession.threadId,
          mode: existingSession ? "resume" : "start",
        });

        const res = await dshBackend.runTurn({
          roleId: request.roleId,
          roleKind: binding.roleKind,
          cwd: candidateSourcePath,
          prompt: request.prompt,
          sessionId: activeSession.threadId,
          resume: Boolean(existingSession),
          provider: request.provider,
          model: request.model,
          effort: request.effort,
        });

        let resultMessageId: string | null = null;
        if (res.turnId) {
          providerStore.recordAttemptTurnId(context.jobId, context.attempt, res.turnId);
        }
        if (res.status === "succeeded" && res.finalResponse) {
          const msg = providerStore.persistTurnAssistantMessage({
            roleId: request.roleId,
            author,
            body: res.finalResponse,
            audience: request.visibility,
            conversationId: request.conversationId ?? undefined,
            agentRequestId: request.id,
            sessionId: activeSession.id,
            turnId: res.turnId ?? res.messageId ?? `turn-${randomUUID()}`,
            itemId: res.messageId ?? `msg-${randomUUID()}`,
            attempt: context.attempt,
          });
          resultMessageId = msg.id;
        }

        const terminalState = cancelRequested && res.status === "failed" ? "cancelled" : res.status;
        providerStore.recordAttemptTerminal({
          jobId: context.jobId,
          attempt: context.attempt,
          state: terminalState,
          resultMessageId,
          lastItemId: res.messageId,
          unknownReason: terminalState === "interrupted_unknown" ? (res.errorMessage ?? "DSH interrupted") : null,
          actualProvider: res.actualProvider,
          actualModel: res.actualModel,
          actualEffort: res.actualEffort,
        });

        return {
          state: terminalState,
          exitCode: terminalState === "succeeded" ? 0 : terminalState === "failed" ? 1 : null,
          endReason: res.errorMessage ?? terminalState,
        };
      })();

      return {
        sessionId: `dsh-job-${context.jobId}`,
        finished: finish,
        cancel: async () => {
          cancelRequested = true;
          const res = await dshBackend.cancelActiveTurn(boundRoleId);
          return { confirmed: res.exited };
        },
        probe: async () => ({ running: false, identityConfirmed: true }),
      };
    },
  };
}
