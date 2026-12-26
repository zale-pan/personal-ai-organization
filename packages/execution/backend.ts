import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const MAX_STREAM_BYTES = 1_048_576;
export const DEFAULT_LOCAL_BACKEND_ID = "local-diagnostic";
export const DEFAULT_LOCAL_BACKEND_VERSION = "1";
export const DEFAULT_LOCAL_TIMEOUT_MS = 30_000;

export type QueueState =
  | "queued"
  | "starting"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "interrupted_unknown";

export interface QueueInput {
  taskId: string;
  roundId: string;
  backend: string;
  backendVersion: string;
  requestId: string;
  agentRequestId?: string | null;
}

export interface QueueJob extends QueueInput {
  id: string;
  projectId: string;
  state: QueueState;
  sequence: number;
  attempt: number;
  runId: string | null;
  ownerToken: string | null;
  unknownLiveCleared?: boolean;
  lastSequence: number;
  inputHash: string;
  agentRequestId: string | null;
}

export interface BackendContext {
  projectId: string;
  taskId: string;
  roundId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  artifactRoot: string;
  agentRequestId?: string | null;
}

export interface BackendResult {
  state: "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted_unknown";
  exitCode: number | null;
  endReason: string;
}

export interface BackendHandle {
  sessionId: string;
  pid?: number;
  finished: Promise<BackendResult>;
  cancel(): Promise<{ confirmed: boolean }>;
  probe(): Promise<{ running: boolean; identityConfirmed: boolean }>;
}

export interface Backend {
  id: string;
  version: string;
  start(context: BackendContext): Promise<BackendHandle>;
}

export type QueueStage = "after_claim" | "before_spawn" | "after_spawn" | "after_receipt";

export interface QueueOptions {
  backends: Backend[];
  onStage?: (stage: QueueStage, job: QueueJob) => void | Promise<void>;
}

export type QueueErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "REQUEST_CONFLICT"
  | "UNSUPPORTED_BACKEND"
  | "RESOURCE_BUSY"
  | "UNKNOWN_EFFECT"
  | "IDENTITY_MISMATCH"
  | "READ_ONLY_RESTORE";

export class QueueError extends Error {
  readonly code: QueueErrorCode;

  constructor(code: QueueErrorCode, message: string) {
    super(message);
    this.name = "QueueError";
    this.code = code;
  }
}

export interface ProcessBackendOptions {
  id: string;
  version: string;
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeQueueInputHash(value: {
  projectId: string;
  taskId: string;
  roundId: string;
  backend: string;
  backendVersion: string;
  agentRequestId?: string | null;
  agentRequestInputHash?: string;
}): string {
  if (typeof value.agentRequestId === "string" && value.agentRequestId.length > 0) {
    return sha256Text(JSON.stringify({
      inputVersion: 2,
      projectId: value.projectId,
      taskId: value.taskId,
      roundId: value.roundId,
      backend: value.backend,
      backendVersion: value.backendVersion,
      agentRequestId: value.agentRequestId,
      agentRequestInputHash: value.agentRequestInputHash ?? "",
    }));
  }
  return sha256Text(JSON.stringify({
    projectId: value.projectId,
    taskId: value.taskId,
    roundId: value.roundId,
    backend: value.backend,
    backendVersion: value.backendVersion,
  }));
}

export function pidAlive(pid: unknown): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch {
    return false;
  }
}

export const INTERNAL_PREPARE_COMMAND = Symbol.for("personal-agent.execution.prepareCommand");

export interface PreparedCommandSpec {
  kind: "os-process" | "injected-backend";
  argv: string[] | null;
  cwd: string | null;
  environment: Record<string, string>;
  environmentFingerprint: string;
}

export interface InternalCommandPreparableBackend extends Backend {
  [INTERNAL_PREPARE_COMMAND]?: (context: BackendContext) => PreparedCommandSpec;
}

export interface CommandBindingInput {
  projectId: string;
  taskId: string;
  roundId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  backend: string;
  backendVersion: string;
  inputHash: string;
  kind: "os-process" | "injected-backend";
  argv: string[] | null;
  cwd: string | null;
  environment: Record<string, string>;
  environmentFingerprint: string;
}

export interface BoundOwnerRecord {
  schemaVersion: number;
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  sessionId: string;
  pid: number;
  ownerPid: number;
  childPid: number | null;
  hasOsChild: boolean;
  startedAt: string;
}

const SENSITIVE_ENV_KEY_RE = /(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|(?:^|_)PASS(?:$|_)|AUTH|CREDENTIAL|COOKIE|PRIVATE|CERT|BEARER|SESSION|SIGNATURE)/i;
const SENSITIVE_ENV_VALUE_RE = /(?:gh[pousr]_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

export function isSensitiveEnvironmentKey(key: string): boolean {
  return SENSITIVE_ENV_KEY_RE.test(key);
}

export function sanitizeCommandEnvironment(rawEnv: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const key of Object.keys(rawEnv).sort()) {
    const value = rawEnv[key];
    if (typeof value !== "string") continue;
    sanitized[key] =
      isSensitiveEnvironmentKey(key) || SENSITIVE_ENV_VALUE_RE.test(value)
        ? "[REDACTED]"
        : value;
  }
  return sanitized;
}

export function computeEnvironmentFingerprint(rawEnv: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(rawEnv).sort()) {
    const value = rawEnv[key];
    if (typeof value === "string") {
      sorted[key] = value;
    }
  }
  return sha256Text(JSON.stringify(sorted));
}

export function normalizeCommandEnvironment(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (typeof entry !== "string") {
      return null;
    }
    sorted[key] = entry;
  }
  return sorted;
}

export function prepareOsCommandSpec(input: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
}): PreparedCommandSpec {
  return {
    kind: "os-process",
    argv: [input.executable, ...input.args],
    cwd: input.cwd,
    environment: sanitizeCommandEnvironment(input.env),
    environmentFingerprint: computeEnvironmentFingerprint(input.env),
  };
}

export function prepareInjectedCommandSpec(): PreparedCommandSpec {
  return {
    kind: "injected-backend",
    argv: null,
    cwd: null,
    environment: {},
    environmentFingerprint: computeEnvironmentFingerprint({}),
  };
}

export function computeCommandBindingFingerprint(input: CommandBindingInput): string {
  return sha256Text(JSON.stringify({
    projectId: input.projectId,
    taskId: input.taskId,
    roundId: input.roundId,
    jobId: input.jobId,
    runId: input.runId,
    attempt: input.attempt,
    ownerToken: input.ownerToken,
    backend: input.backend,
    backendVersion: input.backendVersion,
    inputHash: input.inputHash,
    kind: input.kind,
    argv: input.argv === null ? null : [...input.argv],
    cwd: input.cwd,
    environment: normalizeCommandEnvironment(input.environment) ?? {},
    environmentFingerprint: input.environmentFingerprint,
  }));
}

export function validateCommandRecordShape(raw: unknown): (CommandBindingInput & { cmdFingerprint: string }) | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.projectId !== "string" || !rec.projectId ||
    typeof rec.taskId !== "string" || !rec.taskId ||
    typeof rec.roundId !== "string" || !rec.roundId ||
    typeof rec.jobId !== "string" || !rec.jobId ||
    typeof rec.runId !== "string" || !rec.runId ||
    !Number.isSafeInteger(rec.attempt) || Number(rec.attempt) <= 0 ||
    typeof rec.ownerToken !== "string" || !rec.ownerToken ||
    typeof rec.backend !== "string" || !rec.backend ||
    typeof rec.backendVersion !== "string" || !rec.backendVersion ||
    typeof rec.inputHash !== "string" || !/^[0-9a-f]{64}$/.test(rec.inputHash) ||
    typeof rec.cmdFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(rec.cmdFingerprint) ||
    typeof rec.environmentFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(rec.environmentFingerprint)
  ) {
    return null;
  }
  if (rec.kind !== "os-process" && rec.kind !== "injected-backend") {
    return null;
  }
  let argv: string[] | null = null;
  let cwd: string | null = null;
  if (rec.kind === "os-process") {
    if (
      !Array.isArray(rec.argv) ||
      rec.argv.length === 0 ||
      !rec.argv.every((item) => typeof item === "string" && item.length > 0) ||
      typeof rec.cwd !== "string" ||
      rec.cwd.length === 0
    ) {
      return null;
    }
    argv = [...(rec.argv as string[])];
    cwd = rec.cwd;
  } else {
    if (rec.argv !== null || rec.cwd !== null) {
      return null;
    }
  }
  const env = normalizeCommandEnvironment(rec.environment);
  if (!env) return null;
  for (const [k, v] of Object.entries(env)) {
    if (v !== "[REDACTED]" && (isSensitiveEnvironmentKey(k) || SENSITIVE_ENV_VALUE_RE.test(v))) {
      return null;
    }
  }
  const binding: CommandBindingInput = {
    projectId: rec.projectId,
    taskId: rec.taskId,
    roundId: rec.roundId,
    jobId: rec.jobId,
    runId: rec.runId,
    attempt: Number(rec.attempt),
    ownerToken: rec.ownerToken,
    backend: rec.backend,
    backendVersion: rec.backendVersion,
    inputHash: rec.inputHash,
    kind: rec.kind,
    argv,
    cwd,
    environment: env,
    environmentFingerprint: rec.environmentFingerprint,
  };
  if (computeCommandBindingFingerprint(binding) !== rec.cmdFingerprint) {
    return null;
  }
  return { ...binding, cmdFingerprint: rec.cmdFingerprint };
}

interface ProcessSnapshotRow {
  pid: number;
  ppid: number;
  startedMs: number;
}

export interface BoundOccupancyEntry {
  pid: number;
  ppid: number;
  startedMs: number;
}

export interface BoundOccupancyRecord {
  schemaVersion: number;
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  sessionId: string;
  ownershipEvidenceSource: "win32_job_object" | "process_tree_fallback" | "no_os_child";
  jobObjectName: string | null;
  observedOwnedPids: number[];
  trackedEntries: BoundOccupancyEntry[];
  cleared: boolean;
  updatedAt: string;
}

export interface BoundJobPinRecord {
  schemaVersion: number;
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  sessionId: string;
  jobObjectName: string;
  pinned: boolean;
  exitedBeforeAssign: boolean;
  preStartCaptured?: boolean;
  pinPid: number | null;
  childPid: number;
  assignedPids: number[];
  pinError?: string;
  recordedAt: string;
}

export interface BoundJobEmptyRecord {
  schemaVersion: number;
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  sessionId: string;
  jobObjectName: string;
  pinPid: number;
  clearedByKernelZero: boolean;
  clearedAt: string;
}

export interface BoundJobStateRecord {
  schemaVersion: number;
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  sessionId: string;
  jobObjectName: string;
  pinPid: number;
  livePids: number[];
  observedPids: number[];
  empty: boolean;
  updatedAt: string;
}

function listLiveProcessTreeSnapshot(): ProcessSnapshotRow[] | null {
  try {
    if (process.platform === "win32") {
      const script =
        "Get-CimInstance Win32_Process | ForEach-Object { " +
        "$ms = if ($_.CreationDate) { [int64](([datetimeoffset]$_.CreationDate).ToUnixTimeMilliseconds()) } else { 0 }; " +
        "[PSCustomObject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; startedMs = $ms } " +
        "} | ConvertTo-Json -Compress";
      const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
      }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const rows: ProcessSnapshotRow[] = [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (
          typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0 &&
          typeof rec.ppid === "number" && Number.isInteger(rec.ppid) && rec.ppid >= 0
        ) {
          rows.push({
            pid: rec.pid,
            ppid: rec.ppid,
            startedMs: typeof rec.startedMs === "number" && Number.isFinite(rec.startedMs) ? rec.startedMs : 0,
          });
        }
      }
      return rows;
    }

    if (existsSync("/proc")) {
      const rows: ProcessSnapshotRow[] = [];
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        try {
          const statText = readFileSync(`/proc/${entry}/stat`, "utf8");
          const closeParen = statText.lastIndexOf(")");
          if (closeParen === -1) continue;
          const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
          const ppid = Number(fields[1]);
          if (Number.isInteger(ppid) && ppid >= 0) {
            rows.push({ pid, ppid, startedMs: 0 });
          }
        } catch {
          /* process exited concurrently */
        }
      }
      return rows;
    }
    return null;
  } catch {
    return null;
  }
}

export function hasLiveDescendantProcesses(rootPid: number, minStartedMs?: number): { known: boolean; live: boolean } {
  const snapshot = listLiveProcessTreeSnapshot();
  if (!snapshot) {
    return { known: false, live: true };
  }
  const byParent = new Map<number, ProcessSnapshotRow[]>();
  for (const row of snapshot) {
    let list = byParent.get(row.ppid);
    if (!list) {
      list = [];
      byParent.set(row.ppid, list);
    }
    list.push(row);
  }
  const visited = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of byParent.get(parent) ?? []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      if (minStartedMs !== undefined && child.startedMs > 0 && child.startedMs < minStartedMs - 10_000) {
        continue;
      }
      if (pidAlive(child.pid)) {
        return { known: true, live: true };
      }
      queue.push(child.pid);
    }
  }
  return { known: true, live: false };
}

export function readBoundOwnerRecord(
  artifactRoot: string,
  expected: {
    projectId: string;
    jobId: string;
    runId: string;
    attempt: number;
    ownerToken: string;
    sessionId?: string | null;
  },
): BoundOwnerRecord | null {
  const ownerPath = join(artifactRoot, "owner.json");
  if (!existsSync(ownerPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(ownerPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (
      rec.projectId !== expected.projectId ||
      rec.jobId !== expected.jobId ||
      rec.runId !== expected.runId ||
      rec.attempt !== expected.attempt ||
      rec.ownerToken !== expected.ownerToken ||
      typeof rec.sessionId !== "string" || !rec.sessionId ||
      typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0 ||
      typeof rec.startedAt !== "string" || !Number.isFinite(Date.parse(rec.startedAt))
    ) {
      return null;
    }
    if (expected.sessionId && rec.sessionId !== expected.sessionId) {
      return null;
    }
    const childPid = rec.childPid === null || rec.childPid === undefined ? null : Number(rec.childPid);
    if (childPid !== null && (!Number.isInteger(childPid) || childPid <= 0)) {
      return null;
    }
    const hasOsChild = typeof rec.hasOsChild === "boolean" ? rec.hasOsChild : childPid !== null;
    const ownerPid = typeof rec.ownerPid === "number" && Number.isInteger(rec.ownerPid) && rec.ownerPid > 0
      ? rec.ownerPid
      : rec.pid;
    return {
      schemaVersion: typeof rec.schemaVersion === "number" ? rec.schemaVersion : 1,
      projectId: rec.projectId,
      jobId: rec.jobId,
      runId: rec.runId,
      attempt: rec.attempt,
      ownerToken: rec.ownerToken,
      sessionId: rec.sessionId,
      pid: rec.pid,
      ownerPid,
      childPid,
      hasOsChild,
      startedAt: rec.startedAt,
    };
  } catch {
    return null;
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function computeRunJobObjectName(expected: {
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  sessionId: string;
}): string {
  const digest = createHash("sha256")
    .update([
      expected.projectId,
      expected.jobId,
      expected.runId,
      String(expected.attempt),
      expected.ownerToken,
      expected.sessionId,
    ].join("\0"))
    .digest("hex")
    .slice(0, 32);
  return `Local\\PA_JOB_${digest}`;
}

function buildWin32Kernel32Preamble(): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$asm = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'PAWinJob'), [Reflection.Emit.AssemblyBuilderAccess]::Run)",
    "$mod = $asm.DefineDynamicModule('M')",
    "$tb = $mod.DefineType('K32', 'Public,Abstract,Sealed')",
    "$pinv = [System.Reflection.MethodAttributes]'Public,Static,PinvokeImpl'",
    "$cc = [System.Runtime.InteropServices.CallingConvention]::Winapi",
    "$cs = [System.Runtime.InteropServices.CharSet]::Unicode",
    "function Add-PInvoke($n, $r, $p) {",
    "  $m = $tb.DefinePInvokeMethod($n, 'kernel32.dll', $pinv, 'Standard', $r, $p, $cc, $cs)",
    "  $m.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)",
    "}",
    "Add-PInvoke 'CreateJobObjectW' ([IntPtr]) @([IntPtr], [string])",
    "Add-PInvoke 'OpenJobObjectW' ([IntPtr]) @([uint32], [bool], [string])",
    "Add-PInvoke 'OpenProcess' ([IntPtr]) @([uint32], [bool], [int32])",
    "Add-PInvoke 'AssignProcessToJobObject' ([bool]) @([IntPtr], [IntPtr])",
    "Add-PInvoke 'QueryInformationJobObject' ([bool]) @([IntPtr], [int32], [IntPtr], [uint32], [uint32].MakeByRefType())",
    "Add-PInvoke 'CreateIoCompletionPort' ([IntPtr]) @([IntPtr], [IntPtr], [UIntPtr], [uint32])",
    "Add-PInvoke 'SetInformationJobObject' ([bool]) @([IntPtr], [int32], [IntPtr], [uint32])",
    "Add-PInvoke 'GetQueuedCompletionStatus' ([bool]) @([IntPtr], [uint32].MakeByRefType(), [UIntPtr].MakeByRefType(), [IntPtr].MakeByRefType(), [uint32])",
    "Add-PInvoke 'GetProcessTimes' ([bool]) @([IntPtr], [Int64].MakeByRefType(), [Int64].MakeByRefType(), [Int64].MakeByRefType(), [Int64].MakeByRefType())",
    "Add-PInvoke 'GetExitCodeProcess' ([bool]) @([IntPtr], [uint32].MakeByRefType())",
    "Add-PInvoke 'CreateToolhelp32Snapshot' ([IntPtr]) @([uint32], [uint32])",
    "Add-PInvoke 'Process32FirstW' ([bool]) @([IntPtr], [IntPtr])",
    "Add-PInvoke 'Process32NextW' ([bool]) @([IntPtr], [IntPtr])",
    "Add-PInvoke 'CloseHandle' ([bool]) @([IntPtr])",
    "$K = $tb.CreateType()",
    "function Get-AliveJobPids([IntPtr]$hJob) {",
    "  $cap = 1024; $size = 8 + $cap * [IntPtr]::Size",
    "  $buf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)",
    "  try {",
    "    $ret = [uint32]0",
    "    if (-not $K::QueryInformationJobObject($hJob, 3, $buf, [uint32]$size, [ref]$ret)) { return ,@() }",
    "    $cnt = [System.Runtime.InteropServices.Marshal]::ReadInt32($buf, 4)",
    "    $alive = New-Object 'System.Collections.Generic.List[int]'",
    "    for ($i = 0; $i -lt $cnt; $i++) {",
    "      $pidVal = [int]([System.Runtime.InteropServices.Marshal]::ReadIntPtr($buf, 8 + $i * [IntPtr]::Size).ToInt64())",
    "      if ($pidVal -le 0) { continue }",
    "      $hp = $K::OpenProcess(0x1000, $false, $pidVal)",
    "      if ($hp -ne [IntPtr]::Zero) {",
    "        $ec = [uint32]0",
    "        if ($K::GetExitCodeProcess($hp, [ref]$ec) -and $ec -eq 259) { $alive.Add($pidVal) }",
    "        $K::CloseHandle($hp) | Out-Null",
    "      }",
    "    }",
    "    return ,$alive.ToArray()",
    "  } finally { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($buf) }",
    "}",
  ].join("\n");
}

interface PreStartCaptureTarget {
  isActive(): boolean;
  captureSpawnedPid(pid: number): void;
}

export interface WindowsPreStartJobMonitor {
  runWithSpawnCapture<T>(fn: () => Promise<T>): Promise<T>;
  commit(input: { childPid: number; sessionId: string }): Promise<BoundJobPinRecord>;
  abort(): Promise<void>;
}

const startCaptureAls = new AsyncLocalStorage<PreStartCaptureTarget>();
const SPAWN_CAPTURE_HOOK_SYMBOL = Symbol.for("personalAgent.preStartChildProcessSpawnHook");

function ensureChildProcessSpawnCaptureHook(): void {
  const proto = ChildProcess.prototype as unknown as {
    [SPAWN_CAPTURE_HOOK_SYMBOL]?: boolean;
    spawn?: (this: ChildProcess, ...args: unknown[]) => unknown;
  };
  if (proto[SPAWN_CAPTURE_HOOK_SYMBOL] || typeof proto.spawn !== "function") {
    return;
  }
  proto[SPAWN_CAPTURE_HOOK_SYMBOL] = true;
  const origSpawn = proto.spawn;
  proto.spawn = function patchedChildProcessSpawn(this: ChildProcess, ...args: unknown[]) {
    const result = origSpawn.apply(this, args);
    const target = startCaptureAls.getStore();
    if (
      target &&
      target.isActive() &&
      typeof this.pid === "number" &&
      Number.isInteger(this.pid) &&
      this.pid > 0
    ) {
      target.captureSpawnedPid(this.pid);
    }
    return result;
  };
}

function encodeUtf8Base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function buildWin32MonitorHelpers(minMs: number): string[] {
  return [
    buildWin32Kernel32Preamble(),
    `$utf8 = New-Object System.Text.UTF8Encoding($false)`,
    `function Decode-B64([string]$v) { return [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($v)) }`,
    `function Write-Atomic([string]$tmp, [string]$dst, [string]$txt) {`,
    `  [System.IO.File]::WriteAllText($tmp, $txt, $utf8)`,
    `  if ([System.IO.File]::Exists($dst)) { [System.IO.File]::Delete($dst) }`,
    `  [System.IO.File]::Move($tmp, $dst)`,
    `}`,
    `$minMs = [int64]${minMs}`,
    "function Test-ProcessCreated([int]$pidVal, [int64]$minStartMs) {",
    "  $hp = $K::OpenProcess(0x1000, $false, $pidVal)",
    "  if ($hp -eq [IntPtr]::Zero) { return $false }",
    "  try {",
    "    $ec = [uint32]0",
    "    if (-not $K::GetExitCodeProcess($hp, [ref]$ec) -or $ec -ne 259) { return $false }",
    "    $ct = [Int64]0; $et = [Int64]0; $kt = [Int64]0; $ut = [Int64]0",
    "    if (-not $K::GetProcessTimes($hp, [ref]$ct, [ref]$et, [ref]$kt, [ref]$ut)) { return $false }",
    "    $ms = [int64]($ct / 10000) - [int64]11644473600000",
    "    return ($ms -ge $minStartMs)",
    "  } finally { $K::CloseHandle($hp) | Out-Null }",
    "}",
    "function Get-SnapEdges() {",
    "  $edges = New-Object 'System.Collections.Generic.List[int[]]'",
    "  $snap = $K::CreateToolhelp32Snapshot(2, 0)",
    "  if ($snap -eq [IntPtr](-1)) { return ,$edges }",
    "  $dwSize = if ([IntPtr]::Size -eq 8) { 568 } else { 556 }",
    "  $offPpid = if ([IntPtr]::Size -eq 8) { 32 } else { 24 }",
    "  $pe = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($dwSize)",
    "  try {",
    "    [System.Runtime.InteropServices.Marshal]::WriteInt32($pe, 0, $dwSize)",
    "    if ($K::Process32FirstW($snap, $pe)) {",
    "      do {",
    "        $p = [System.Runtime.InteropServices.Marshal]::ReadInt32($pe, 8)",
    "        $pp = [System.Runtime.InteropServices.Marshal]::ReadInt32($pe, $offPpid)",
    "        if ($p -gt 0 -and $pp -ge 0) { $edges.Add(@($p, $pp)) }",
    "      } while ($K::Process32NextW($snap, $pe))",
    "    }",
    "  } finally {",
    "    [System.Runtime.InteropServices.Marshal]::FreeHGlobal($pe)",
    "    $K::CloseHandle($snap) | Out-Null",
    "  }",
    "  return ,$edges",
    "}",
    "function Create-BoundIocpJob([string]$jobName) {",
    "  $hJob = $K::CreateJobObjectW([IntPtr]::Zero, $jobName)",
    "  $iocp = $K::CreateIoCompletionPort([IntPtr](-1), [IntPtr]::Zero, [UIntPtr]::Zero, 1)",
    "  $assocSize = [IntPtr]::Size * 2",
    "  $assocBuf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($assocSize)",
    "  [System.Runtime.InteropServices.Marshal]::WriteIntPtr($assocBuf, 0, [IntPtr]1)",
    "  [System.Runtime.InteropServices.Marshal]::WriteIntPtr($assocBuf, [IntPtr]::Size, $iocp)",
    "  $null = $K::SetInformationJobObject($hJob, 7, $assocBuf, [uint32]$assocSize)",
    "  [System.Runtime.InteropServices.Marshal]::FreeHGlobal($assocBuf)",
    "  return @($hJob, $iocp)",
    "}",
  ];
}

const PRE_START_READY_TIMEOUT_MS = 15_000;

function launchHiddenMonitorPs1(monPs1Path: string): Promise<{ pid: number | null; error?: string }> {
  const launchScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    `$monPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodeUtf8Base64(monPs1Path)}'))`,
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    "$psi.FileName = ($env:WINDIR + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')",
    "$psi.Arguments = ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"' + $monPath + '\"')",
    "$psi.UseShellExecute = $true",
    "$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden",
    "$p = [System.Diagnostics.Process]::Start($psi)",
    "[Console]::Out.WriteLine($p.Id)",
  ].join("\n");
  const launchEnc = Buffer.from(launchScript, "utf16le").toString("base64");
  return new Promise((resolveLaunch) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", launchEnc],
      { windowsHide: true, encoding: "utf8", timeout: PRE_START_READY_TIMEOUT_MS },
      (err, stdout) => {
        const pidNum = Number(String(stdout ?? "").trim());
        const pid = Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null;
        resolveLaunch({ pid, ...(err ? { error: err.message } : {}) });
      },
    );
  });
}

function readNamedPipeLineSync(fd: number): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.allocUnsafe(256);
  while (true) {
    let n = 0;
    try {
      n = readSync(fd, buf, 0, buf.length, null);
    } catch {
      break;
    }
    if (n <= 0) break;
    const nlIdx = buf.indexOf(0x0a, 0);
    if (nlIdx !== -1 && nlIdx < n) {
      chunks.push(Buffer.from(buf.subarray(0, nlIdx)));
      break;
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
}

function buildRunJobBindingJsonPrefixes(input: {
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  sessionId: string;
  jobObjectName: string;
}): { statePrefixJson: string; emptyPrefixJson: string } {
  const baseBinding = {
    schemaVersion: 1,
    projectId: input.projectId,
    jobId: input.jobId,
    runId: input.runId,
    attempt: input.attempt,
    ownerToken: input.ownerToken,
    sessionId: input.sessionId,
    jobObjectName: input.jobObjectName,
  };
  const emptyPrefixJson =
    JSON.stringify({
      ...baseBinding,
      clearedByKernelZero: true,
    }).slice(0, -1) + ",";
  const statePrefixJson = JSON.stringify(baseBinding).slice(0, -1) + ",";
  return { statePrefixJson, emptyPrefixJson };
}

/**
 * Establishes a pre-start Win32 monitor session before Backend.start() runs:
 * immediately binds spawned Node child processes into per-candidate Kernel Job Objects
 * and concurrently records OS process creation edges so broken intermediate chains
 * created prior to handle return remain tracked until kernel ACTIVE_PROCESS_ZERO.
 */
export async function beginWindowsPreStartJobMonitor(input: {
  artifactRoot: string;
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  jobStartedAt: string;
}): Promise<WindowsPreStartJobMonitor> {
  if (process.platform !== "win32") {
    return {
      runWithSpawnCapture: (fn) => fn(),
      commit: async ({ childPid, sessionId }) => ({
        schemaVersion: 1,
        projectId: input.projectId,
        jobId: input.jobId,
        runId: input.runId,
        attempt: input.attempt,
        ownerToken: input.ownerToken,
        sessionId,
        jobObjectName: computeRunJobObjectName({ ...input, sessionId }),
        pinned: false,
        exitedBeforeAssign: false,
        pinPid: null,
        childPid,
        assignedPids: [],
        recordedAt: new Date().toISOString(),
      }),
      abort: async () => undefined,
    };
  }

  ensureChildProcessSpawnCaptureHook();
  mkdirSync(input.artifactRoot, { recursive: true });
  const pinStagingDir = join(tmpdir(), `pa-job-pin-${process.pid}-${randomUUID()}`);
  mkdirSync(pinStagingDir, { recursive: true });
  const monPs1Path = join(pinStagingDir, "pin-monitor.ps1");
  const readyPath = join(pinStagingDir, "pin-ready.json");
  const readyTmpPath = join(pinStagingDir, "pin-ready.tmp");
  const pipeName = `pa-pin-${process.pid}-${randomUUID()}`;
  const parsedStart = Date.parse(input.jobStartedAt);
  const jobStartedMs = Number.isFinite(parsedStart) ? parsedStart : Date.now();
  const minMs = Math.trunc(jobStartedMs) - 5000;

  const monScript = [
    ...buildWin32MonitorHelpers(minMs),
    `$readyPath = Decode-B64 '${encodeUtf8Base64(readyPath)}'`,
    `$readyTmpPath = Decode-B64 '${encodeUtf8Base64(readyTmpPath)}'`,
    `$pipeName = Decode-B64 '${encodeUtf8Base64(pipeName)}'`,
    "$candJobs = New-Object 'System.Collections.Generic.Dictionary[int, IntPtr]'",
    "$candObserved = New-Object 'System.Collections.Generic.Dictionary[int, System.Collections.Generic.HashSet[int]]'",
    "$lastSnapPids = New-Object 'System.Collections.Generic.HashSet[int]'",
    "$snapEdgeMap = New-Object 'System.Collections.Generic.Dictionary[int, System.Collections.Generic.List[int]]'",
    "function Add-SnapEdge([int]$ppidVal, [int]$pidVal) {",
    "  if (-not $snapEdgeMap.ContainsKey($ppidVal)) {",
    "    $snapEdgeMap[$ppidVal] = New-Object 'System.Collections.Generic.List[int]'",
    "  }",
    "  $lst = $snapEdgeMap[$ppidVal]",
    "  if (-not $lst.Contains($pidVal)) { $lst.Add($pidVal) }",
    "}",
    "foreach ($pair in (Get-SnapEdges)) { [void]$lastSnapPids.Add($pair[0]) }",
    "function Record-SnapshotEdges() {",
    "  $curSnap = New-Object 'System.Collections.Generic.HashSet[int]'",
    "  foreach ($pair in (Get-SnapEdges)) {",
    "    $p = $pair[0]; $pp = $pair[1]",
    "    [void]$curSnap.Add($p)",
    "    if (-not $lastSnapPids.Contains($p)) {",
    "      if (Test-ProcessCreated $p $minMs) { Add-SnapEdge $pp $p }",
    "    }",
    "  }",
    "  $script:lastSnapPids = $curSnap",
    "}",
    // A detached helper can finish starting after Node has given up. Limit
    // only the unconnected handshake. A committed job may outlive its owner.
    "$pipe = New-Object System.IO.Pipes.NamedPipeServerStream($pipeName, [System.IO.Pipes.PipeDirection]::InOut, 1, [System.IO.Pipes.PipeTransmissionMode]::Byte, [System.IO.Pipes.PipeOptions]::Asynchronous)",
    "try {",
    "  $connection = $pipe.BeginWaitForConnection($null, $null)",
    "  Write-Atomic $readyTmpPath $readyPath ('{\"status\":\"READY\",\"pinPid\":' + $PID + '}')",
    "  $timer = [Diagnostics.Stopwatch]::StartNew()",
    "  while (-not $connection.AsyncWaitHandle.WaitOne(200)) {",
    `    if (-not [IO.File]::Exists($readyPath) -or $timer.ElapsedMilliseconds -ge ${PRE_START_READY_TIMEOUT_MS}) {`,
    "      $pipe.Dispose(); exit 1",
    "    }",
    "  }",
    "  $pipe.EndWaitForConnection($connection)",
    "} catch { $pipe.Dispose(); exit 1 }",
    "$sr = New-Object System.IO.StreamReader($pipe)",
    "$sw = New-Object System.IO.StreamWriter($pipe); $sw.AutoFlush = $true",
    "$commitParts = $null",
    "while ($true) {",
    "  $readTask = $sr.ReadLineAsync()",
    "  while (-not $readTask.IsCompleted) {",
    "    Record-SnapshotEdges",
    "    [void]([IAsyncResult]$readTask).AsyncWaitHandle.WaitOne(2)",
    "  }",
    "  Record-SnapshotEdges",
    "  $line = if ($readTask.IsFaulted -or $readTask.IsCanceled) { $null } else { $readTask.Result }",
    "  if ($null -eq $line -or $line -eq 'ABORT') {",
    "    try { $sw.WriteLine('ABORTED') } catch {}",
    "    foreach ($kv in $candJobs.Values) { $K::CloseHandle($kv) | Out-Null }",
    "    $pipe.Dispose()",
    "    exit 0",
    "  }",
    "  if ($line.StartsWith('CAND ')) {",
    "    $cpid = [int]$line.Substring(5).Trim()",
    "    if ($cpid -gt 0 -and -not $candJobs.ContainsKey($cpid)) {",
    "      $hp = $K::OpenProcess(0x1101, $false, $cpid)",
    "      if ($hp -ne [IntPtr]::Zero) {",
    "        $ec = [uint32]0",
    "        if ($K::GetExitCodeProcess($hp, [ref]$ec) -and $ec -eq 259 -and (Test-ProcessCreated $cpid $minMs)) {",
    "          $hj = $K::CreateJobObjectW([IntPtr]::Zero, $null)",
    "          if ($hj -ne [IntPtr]::Zero) {",
    "            if ($K::AssignProcessToJobObject($hj, $hp)) {",
    "              $candJobs[$cpid] = $hj",
    "              $hs = New-Object 'System.Collections.Generic.HashSet[int]'",
    "              [void]$hs.Add($cpid)",
    "              $candObserved[$cpid] = $hs",
    "            } else {",
    "              $K::CloseHandle($hj) | Out-Null",
    "            }",
    "          }",
    "        }",
    "        $K::CloseHandle($hp) | Out-Null",
    "      }",
    "    }",
    "    $sw.WriteLine('OK')",
    "    continue",
    "  }",
    "  if ($line.StartsWith('COMMIT ')) {",
    "    $commitParts = $line.Substring(7).Split('|')",
    "    break",
    "  }",
    "}",
    "$jobName = Decode-B64 $commitParts[0]",
    "$statePath = Decode-B64 $commitParts[1]",
    "$stateTmpPath = Decode-B64 $commitParts[2]",
    "$emptyPath = Decode-B64 $commitParts[3]",
    "$emptyTmpPath = Decode-B64 $commitParts[4]",
    "$statePrefix = Decode-B64 $commitParts[5]",
    "$emptyPrefix = Decode-B64 $commitParts[6]",
    "$rootPid = [int]$commitParts[7]",
    "$hCand = [IntPtr]::Zero",
    "$preStartFlag = 0",
    "if ($candJobs.ContainsKey($rootPid)) {",
    "  $hCand = $candJobs[$rootPid]",
    "  $preStartFlag = 1",
    "}",
    "foreach ($kPid in @($candJobs.Keys)) {",
    "  if ($kPid -ne $rootPid) { $K::CloseHandle($candJobs[$kPid]) | Out-Null }",
    "}",
    "$jp = Create-BoundIocpJob $jobName",
    "$hJob = $jp[0]; $iocp = $jp[1]",
    "$tree = New-Object 'System.Collections.Generic.HashSet[int]'",
    "$observed = New-Object 'System.Collections.Generic.HashSet[int]'",
    "$assigned = New-Object 'System.Collections.Generic.HashSet[int]'",
    "$firstErr = 0",
    "if ($hCand -ne [IntPtr]::Zero) {",
    "  foreach ($cp in (Get-AliveJobPids $hCand)) { [void]$tree.Add($cp); [void]$observed.Add($cp) }",
    "  if ($candObserved.ContainsKey($rootPid)) {",
    "    foreach ($op in $candObserved[$rootPid]) { [void]$observed.Add($op) }",
    "  }",
    "}",
    "if (Test-ProcessCreated $rootPid $minMs) { [void]$tree.Add($rootPid); [void]$observed.Add($rootPid) }",
    "$bfsVisited = New-Object 'System.Collections.Generic.HashSet[int]'",
    "$bfsQueue = New-Object 'System.Collections.Generic.Queue[int]'",
    "[void]$bfsVisited.Add($rootPid)",
    "$bfsQueue.Enqueue($rootPid)",
    "while ($bfsQueue.Count -gt 0) {",
    "  $curP = $bfsQueue.Dequeue()",
    "  if ($snapEdgeMap.ContainsKey($curP)) {",
    "    foreach ($chP in $snapEdgeMap[$curP]) {",
    "      if (-not $bfsVisited.Contains($chP)) {",
    "        [void]$bfsVisited.Add($chP)",
    "        [void]$observed.Add($chP)",
    "        $bfsQueue.Enqueue($chP)",
    "        if (Test-ProcessCreated $chP $minMs) { [void]$tree.Add($chP) }",
    "      }",
    "    }",
    "  }",
    "}",
    "for ($pass = 0; $pass -lt 6; $pass++) {",
    "  $added = 0",
    "  foreach ($pair in (Get-SnapEdges)) {",
    "    $p = $pair[0]; $pp = $pair[1]",
    "    if (-not $tree.Contains($p) -and ($pp -eq $rootPid -or $tree.Contains($pp))) {",
    "      if (Test-ProcessCreated $p $minMs) { [void]$tree.Add($p); $added++ }",
    "    }",
    "  }",
    "  $treeArr = New-Object 'int[]' $tree.Count",
    "  $tree.CopyTo($treeArr)",
    "  foreach ($p in $treeArr) {",
    "    [void]$observed.Add($p)",
    "    if ($assigned.Contains($p)) { continue }",
    "    $hp = $K::OpenProcess(0x1101, $false, $p)",
    "    if ($hp -ne [IntPtr]::Zero) {",
    "      $ec = [uint32]0",
    "      if ($K::GetExitCodeProcess($hp, [ref]$ec) -and $ec -eq 259) {",
    "        if ($K::AssignProcessToJobObject($hJob, $hp)) { [void]$assigned.Add($p) }",
    "        else {",
    "          $lastErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()",
    "          if ($firstErr -eq 0 -and $lastErr -ne 0) { $firstErr = $lastErr }",
    "        }",
    "      }",
    "      $K::CloseHandle($hp) | Out-Null",
    "    }",
    "  }",
    "  if ($added -eq 0 -and $pass -gt 0) { break }",
    "}",
    "if ($hCand -ne [IntPtr]::Zero) {",
    "  foreach ($cp in (Get-AliveJobPids $hCand)) {",
    "    [void]$observed.Add($cp)",
    "    if (-not $assigned.Contains($cp)) {",
    "      $hp = $K::OpenProcess(0x1101, $false, $cp)",
    "      if ($hp -ne [IntPtr]::Zero) {",
    "        $ec = [uint32]0",
    "        if ($K::GetExitCodeProcess($hp, [ref]$ec) -and $ec -eq 259) {",
    "          if ($K::AssignProcessToJobObject($hJob, $hp)) { [void]$assigned.Add($cp) }",
    "        }",
    "        $K::CloseHandle($hp) | Out-Null",
    "      }",
    "    }",
    "  }",
    "}",
    "$postCandAlive = if ($hCand -ne [IntPtr]::Zero) { Get-AliveJobPids $hCand } else { [int[]]@() }",
    "if ($assigned.Count -eq 0 -and $postCandAlive.Length -eq 0) {",
    "  $st = if ($firstErr -ne 0) { 'ASSIGN_FAILED' } else { 'DEAD_BEFORE_ASSIGN' }",
    "  $sw.WriteLine(\"$st|$PID|$firstErr|$preStartFlag|\")",
    "  $pipe.Dispose()",
    "  if ($hCand -ne [IntPtr]::Zero) { $K::CloseHandle($hCand) | Out-Null }",
    "  $K::CloseHandle($iocp) | Out-Null",
    "  $K::CloseHandle($hJob) | Out-Null",
    "  exit 0",
    "}",
    "$assignedArr = New-Object 'int[]' $assigned.Count",
    "$assigned.CopyTo($assignedArr)",
    "foreach ($ap in $assignedArr) { [void]$observed.Add($ap) }",
    "$lastStateSig = ''",
    "function Sync-JobState([int[]]$liveArr, [bool]$isEmpty) {",
    "  foreach ($lp in $liveArr) { [void]$observed.Add($lp) }",
    "  $obsArr = New-Object 'int[]' $observed.Count",
    "  $observed.CopyTo($obsArr)",
    "  [Array]::Sort($liveArr)",
    "  [Array]::Sort($obsArr)",
    "  $sig = ($liveArr -join ',') + '|' + ($obsArr -join ',') + '|' + $isEmpty",
    "  if ($sig -eq $script:lastStateSig) { return }",
    "  $script:lastStateSig = $sig",
    "  $empStr = if ($isEmpty) { 'true' } else { 'false' }",
    "  $stJson = $statePrefix + '\"pinPid\":' + $PID + ',\"livePids\":[' + ($liveArr -join ',') + '],\"observedPids\":[' + ($obsArr -join ',') + '],\"empty\":' + $empStr + ',\"updatedAt\":\"' + [DateTime]::UtcNow.ToString('o') + '\"}'",
    "  Write-Atomic $stateTmpPath $statePath $stJson",
    "}",
    "$initUnion = New-Object 'System.Collections.Generic.HashSet[int]'",
    "foreach ($ap in $assignedArr) { [void]$initUnion.Add($ap) }",
    "foreach ($cp in $postCandAlive) { [void]$initUnion.Add($cp) }",
    "$initArr = New-Object 'int[]' $initUnion.Count",
    "$initUnion.CopyTo($initArr)",
    "Sync-JobState $initArr $false",
    "$sw.WriteLine('ASSIGNED|' + $PID + '|0|' + $preStartFlag + '|' + ($initArr -join ','))",
    "$pipe.Dispose()",
    "$n = [uint32]0; $key = [UIntPtr]::Zero; $ov = [IntPtr]::Zero",
    "while ($true) {",
    "  $aliveJob = Get-AliveJobPids $hJob",
    "  $aliveCand = if ($hCand -ne [IntPtr]::Zero) { Get-AliveJobPids $hCand } else { [int[]]@() }",
    "  if ($aliveCand.Length -gt 0) {",
    "    $jobSet = New-Object 'System.Collections.Generic.HashSet[int]'",
    "    foreach ($jp in $aliveJob) { [void]$jobSet.Add($jp) }",
    "    foreach ($cp in $aliveCand) {",
    "      if (-not $jobSet.Contains($cp)) {",
    "        $hp2 = $K::OpenProcess(0x1101, $false, $cp)",
    "        if ($hp2 -ne [IntPtr]::Zero) {",
    "          $ec2 = [uint32]0",
    "          if ($K::GetExitCodeProcess($hp2, [ref]$ec2) -and $ec2 -eq 259) {",
    "            $null = $K::AssignProcessToJobObject($hJob, $hp2)",
    "          }",
    "          $K::CloseHandle($hp2) | Out-Null",
    "        }",
    "      }",
    "    }",
    "    $aliveJob = Get-AliveJobPids $hJob",
    "  }",
    "  $unionSet = New-Object 'System.Collections.Generic.HashSet[int]'",
    "  foreach ($jp in $aliveJob) { [void]$unionSet.Add($jp) }",
    "  foreach ($cp in $aliveCand) { [void]$unionSet.Add($cp) }",
    "  if ($unionSet.Count -eq 0) { break }",
    "  $unionArr = New-Object 'int[]' $unionSet.Count",
    "  $unionSet.CopyTo($unionArr)",
    "  Sync-JobState $unionArr $false",
    "  $gOk = $K::GetQueuedCompletionStatus($iocp, [ref]$n, [ref]$key, [ref]$ov, 250)",
    "  if ($gOk) {",
    "    if ($n -eq 4) {",
    "      $candAfter = if ($hCand -ne [IntPtr]::Zero) { Get-AliveJobPids $hCand } else { [int[]]@() }",
    "      if ($candAfter.Length -eq 0) { break }",
    "    }",
    "    if ($n -eq 6) { $np = [int]$ov.ToInt64(); if ($np -gt 0) { [void]$observed.Add($np) } }",
    "  }",
    "}",
    "Sync-JobState ([int[]]@()) $true",
    "$emptyJson = $emptyPrefix + '\"pinPid\":' + $PID + ',\"clearedAt\":\"' + [DateTime]::UtcNow.ToString('o') + '\"}'",
    "Write-Atomic $emptyTmpPath $emptyPath $emptyJson",
    "if ($hCand -ne [IntPtr]::Zero) { $K::CloseHandle($hCand) | Out-Null }",
    "$K::CloseHandle($iocp) | Out-Null",
    "$K::CloseHandle($hJob) | Out-Null",
  ].join("\n");

  writeFileSync(monPs1Path, monScript, "utf8");

  let launchedPid: number | null = null;
  let startupError: string | null = null;
  let pipeFd: number | null = null;
  let finalized = false;

  const cleanupStaging = () => {
    try {
      rmSync(pinStagingDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup race */
    }
  };

  void launchHiddenMonitorPs1(monPs1Path).then((res) => {
    if (res.pid !== null) launchedPid = res.pid;
    if (res.error && !existsSync(readyPath)) startupError = res.error;
  });

  const readyDeadline = Date.now() + PRE_START_READY_TIMEOUT_MS;
  while (Date.now() < readyDeadline) {
    if (existsSync(readyPath)) {
      try {
        const readyObj = JSON.parse(readFileSync(readyPath, "utf8")) as { status?: string; pinPid?: number };
        if (readyObj.status === "READY") {
          if (isPositiveInt(readyObj.pinPid)) launchedPid = readyObj.pinPid;
          for (let attempt = 0; attempt < 10; attempt += 1) {
            try {
              pipeFd = openSync(`\\\\.\\pipe\\${pipeName}`, "r+");
              break;
            } catch {
              await delay(10);
            }
          }
          break;
        }
      } catch {
        // Wait for atomic move to finish
      }
    }
    if (startupError) break;
    await delay(15);
  }

  if (pipeFd === null) {
    cleanupStaging();
    const errMsg = startupError ?? "pre-start job monitor timed out before becoming ready";
    return {
      runWithSpawnCapture: (fn) => fn(),
      commit: async ({ childPid, sessionId }) => ({
        schemaVersion: 1,
        projectId: input.projectId,
        jobId: input.jobId,
        runId: input.runId,
        attempt: input.attempt,
        ownerToken: input.ownerToken,
        sessionId,
        jobObjectName: computeRunJobObjectName({ ...input, sessionId }),
        pinned: false,
        exitedBeforeAssign: false,
        preStartCaptured: false,
        pinPid: launchedPid,
        childPid,
        assignedPids: [],
        pinError: errMsg,
        recordedAt: new Date().toISOString(),
      }),
      abort: async () => undefined,
    };
  }

  let captureActive = true;
  const capturedPids = new Set<number>();

  const target: PreStartCaptureTarget = {
    isActive: () => captureActive && !finalized && pipeFd !== null,
    captureSpawnedPid: (pid: number) => {
      if (pipeFd === null || finalized || capturedPids.has(pid)) return;
      capturedPids.add(pid);
      try {
        writeSync(pipeFd, `CAND ${pid}\n`);
        void readNamedPipeLineSync(pipeFd);
      } catch {
        /* ignore broken pipe if monitor died */
      }
    },
  };

  return {
    runWithSpawnCapture: (fn) => startCaptureAls.run(target, fn),
    commit: async ({ childPid, sessionId }) => {
      captureActive = false;
      if (finalized) {
        throw new Error("pre-start monitor already finalized");
      }
      finalized = true;
      const jobObjectName = computeRunJobObjectName({ ...input, sessionId });
      const emptyPath = join(input.artifactRoot, "job-empty.json");
      const emptyTmpPath = join(input.artifactRoot, `job-empty.${process.pid}.${Date.now()}.tmp`);
      const statePath = join(input.artifactRoot, "job-state.json");
      const stateTmpPath = join(input.artifactRoot, `job-state.${process.pid}.${Date.now()}.tmp`);
      const { statePrefixJson, emptyPrefixJson } = buildRunJobBindingJsonPrefixes({
        ...input,
        sessionId,
        jobObjectName,
      });
      const fd = pipeFd!;
      pipeFd = null;
      try {
        const payload = [
          encodeUtf8Base64(jobObjectName),
          encodeUtf8Base64(statePath),
          encodeUtf8Base64(stateTmpPath),
          encodeUtf8Base64(emptyPath),
          encodeUtf8Base64(emptyTmpPath),
          encodeUtf8Base64(statePrefixJson),
          encodeUtf8Base64(emptyPrefixJson),
          String(childPid),
        ].join("|");
        writeSync(fd, `COMMIT ${payload}\n`);
        const reply = readNamedPipeLineSync(fd);
        const parts = reply.split("|");
        const status = parts[0] ?? "";
        const resolvedPinPid = isPositiveInt(Number(parts[1])) ? Number(parts[1]) : launchedPid;
        const winErr = Number(parts[2] ?? 0);
        const preStartCaptured = parts[3] === "1";
        const assignedPids = (parts[4] ?? "")
          .split(",")
          .filter((x) => x.trim().length > 0)
          .map((x) => Number(x))
          .filter((x) => isPositiveInt(x));

        if (status === "ASSIGNED") {
          return {
            schemaVersion: 1,
            projectId: input.projectId,
            jobId: input.jobId,
            runId: input.runId,
            attempt: input.attempt,
            ownerToken: input.ownerToken,
            sessionId,
            jobObjectName,
            pinned: true,
            exitedBeforeAssign: false,
            preStartCaptured,
            pinPid: resolvedPinPid,
            childPid,
            assignedPids,
            recordedAt: new Date().toISOString(),
          };
        }
        if (status === "DEAD_BEFORE_ASSIGN") {
          return {
            schemaVersion: 1,
            projectId: input.projectId,
            jobId: input.jobId,
            runId: input.runId,
            attempt: input.attempt,
            ownerToken: input.ownerToken,
            sessionId,
            jobObjectName,
            pinned: false,
            exitedBeforeAssign: true,
            preStartCaptured,
            pinPid: resolvedPinPid,
            childPid,
            assignedPids: [],
            recordedAt: new Date().toISOString(),
          };
        }
        return {
          schemaVersion: 1,
          projectId: input.projectId,
          jobId: input.jobId,
          runId: input.runId,
          attempt: input.attempt,
          ownerToken: input.ownerToken,
          sessionId,
          jobObjectName,
          pinned: false,
          exitedBeforeAssign: false,
          preStartCaptured,
          pinPid: resolvedPinPid,
          childPid,
          assignedPids: [],
          pinError: status ? `AssignProcessToJobObject failed with status ${status} err=${winErr}` : "pre-start commit received empty monitor reply",
          recordedAt: new Date().toISOString(),
        };
      } catch (err) {
        return {
          schemaVersion: 1,
          projectId: input.projectId,
          jobId: input.jobId,
          runId: input.runId,
          attempt: input.attempt,
          ownerToken: input.ownerToken,
          sessionId,
          jobObjectName,
          pinned: false,
          exitedBeforeAssign: false,
          preStartCaptured: capturedPids.has(childPid),
          pinPid: launchedPid,
          childPid,
          assignedPids: [],
          pinError: err instanceof Error ? err.message : String(err),
          recordedAt: new Date().toISOString(),
        };
      } finally {
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
        cleanupStaging();
      }
    },
    abort: async () => {
      captureActive = false;
      if (finalized) return;
      finalized = true;
      const fd = pipeFd;
      pipeFd = null;
      if (fd !== null) {
        try {
          writeSync(fd, "ABORT\n");
          void readNamedPipeLineSync(fd);
        } catch {
          /* ignore */
        }
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
      }
      cleanupStaging();
    },
  };
}

/**
 * Pins a newly spawned backend root process (and any descendants already spawned before attach)
 * into a bound Windows Kernel Job Object held by a detached IOCP completion monitor until
 * JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO confirms all owned processes in the job have exited.
 */
export async function pinWindowsJobTree(input: {
  artifactRoot: string;
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  sessionId: string;
  childPid: number;
  jobStartedAt: string;
}): Promise<BoundJobPinRecord> {
  const jobObjectName = computeRunJobObjectName(input);
  const emptyPath = join(input.artifactRoot, "job-empty.json");
  const emptyTmpPath = join(input.artifactRoot, `job-empty.${process.pid}.${Date.now()}.tmp`);
  const statePath = join(input.artifactRoot, "job-state.json");
  const stateTmpPath = join(input.artifactRoot, `job-state.${process.pid}.${Date.now()}.tmp`);
  const parsedStart = Date.parse(input.jobStartedAt);
  const jobStartedMs = Number.isFinite(parsedStart) ? parsedStart : Date.now();

  if (process.platform !== "win32") {
    return {
      schemaVersion: 1,
      projectId: input.projectId,
      jobId: input.jobId,
      runId: input.runId,
      attempt: input.attempt,
      ownerToken: input.ownerToken,
      sessionId: input.sessionId,
      jobObjectName,
      pinned: false,
      exitedBeforeAssign: false,
      pinPid: null,
      childPid: input.childPid,
      assignedPids: [],
      recordedAt: new Date().toISOString(),
    };
  }

  mkdirSync(input.artifactRoot, { recursive: true });
  const pinStagingDir = join(tmpdir(), `pa-job-pin-${process.pid}-${randomUUID()}`);
  mkdirSync(pinStagingDir, { recursive: true });
  const monPs1Path = join(pinStagingDir, "pin-monitor.ps1");
  const readyPath = join(pinStagingDir, "pin-ready.json");
  const readyTmpPath = join(pinStagingDir, "pin-ready.tmp");

  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const baseBinding = {
    schemaVersion: 1,
    projectId: input.projectId,
    jobId: input.jobId,
    runId: input.runId,
    attempt: input.attempt,
    ownerToken: input.ownerToken,
    sessionId: input.sessionId,
    jobObjectName,
  };
  const emptyPrefixJson =
    JSON.stringify({
      ...baseBinding,
      clearedByKernelZero: true,
    }).slice(0, -1) + ",";
  const statePrefixJson = JSON.stringify(baseBinding).slice(0, -1) + ",";

  const minMs = Math.trunc(jobStartedMs) - 5000;

  const monScript = [
    buildWin32Kernel32Preamble(),
    `$utf8 = New-Object System.Text.UTF8Encoding($false)`,
    `function Decode-B64([string]$v) { return [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($v)) }`,
    `function Write-Atomic([string]$tmp, [string]$dst, [string]$txt) {`,
    `  [System.IO.File]::WriteAllText($tmp, $txt, $utf8)`,
    `  if ([System.IO.File]::Exists($dst)) { [System.IO.File]::Delete($dst) }`,
    `  [System.IO.File]::Move($tmp, $dst)`,
    `}`,
    `$jobName = Decode-B64 '${b64(jobObjectName)}'`,
    `$emptyPath = Decode-B64 '${b64(emptyPath)}'`,
    `$emptyTmpPath = Decode-B64 '${b64(emptyTmpPath)}'`,
    `$statePath = Decode-B64 '${b64(statePath)}'`,
    `$stateTmpPath = Decode-B64 '${b64(stateTmpPath)}'`,
    `$readyPath = Decode-B64 '${b64(readyPath)}'`,
    `$readyTmpPath = Decode-B64 '${b64(readyTmpPath)}'`,
    `$emptyPrefix = Decode-B64 '${b64(emptyPrefixJson)}'`,
    `$statePrefix = Decode-B64 '${b64(statePrefixJson)}'`,
    `$rootPid = [int]${input.childPid}`,
    `$minMs = [int64]${minMs}`,
    "function Test-ProcessCreated([int]$pidVal, [int64]$minStartMs) {",
    "  $hp = $K::OpenProcess(0x1000, $false, $pidVal)",
    "  if ($hp -eq [IntPtr]::Zero) { return $false }",
    "  try {",
    "    $ec = [uint32]0",
    "    if (-not $K::GetExitCodeProcess($hp, [ref]$ec) -or $ec -ne 259) { return $false }",
    "    $ct = [Int64]0; $et = [Int64]0; $kt = [Int64]0; $ut = [Int64]0",
    "    if (-not $K::GetProcessTimes($hp, [ref]$ct, [ref]$et, [ref]$kt, [ref]$ut)) { return $false }",
    "    $ms = [int64]($ct / 10000) - [int64]11644473600000",
    "    return ($ms -ge $minStartMs)",
    "  } finally { $K::CloseHandle($hp) | Out-Null }",
    "}",
    "function Get-SnapEdges() {",
    "  $edges = New-Object 'System.Collections.Generic.List[int[]]'",
    "  $snap = $K::CreateToolhelp32Snapshot(2, 0)",
    "  if ($snap -eq [IntPtr](-1)) { return ,$edges }",
    "  $dwSize = if ([IntPtr]::Size -eq 8) { 568 } else { 556 }",
    "  $offPpid = if ([IntPtr]::Size -eq 8) { 32 } else { 24 }",
    "  $pe = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($dwSize)",
    "  try {",
    "    [System.Runtime.InteropServices.Marshal]::WriteInt32($pe, 0, $dwSize)",
    "    if ($K::Process32FirstW($snap, $pe)) {",
    "      do {",
    "        $p = [System.Runtime.InteropServices.Marshal]::ReadInt32($pe, 8)",
    "        $pp = [System.Runtime.InteropServices.Marshal]::ReadInt32($pe, $offPpid)",
    "        if ($p -gt 0 -and $pp -ge 0) { $edges.Add(@($p, $pp)) }",
    "      } while ($K::Process32NextW($snap, $pe))",
    "    }",
    "  } finally {",
    "    [System.Runtime.InteropServices.Marshal]::FreeHGlobal($pe)",
    "    $K::CloseHandle($snap) | Out-Null",
    "  }",
    "  return ,$edges",
    "}",
    "$hJob = $K::CreateJobObjectW([IntPtr]::Zero, $jobName)",
    "$iocp = $K::CreateIoCompletionPort([IntPtr](-1), [IntPtr]::Zero, [UIntPtr]::Zero, 1)",
    "$assocSize = [IntPtr]::Size * 2",
    "$assocBuf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($assocSize)",
    "[System.Runtime.InteropServices.Marshal]::WriteIntPtr($assocBuf, 0, [IntPtr]1)",
    "[System.Runtime.InteropServices.Marshal]::WriteIntPtr($assocBuf, [IntPtr]::Size, $iocp)",
    "$null = $K::SetInformationJobObject($hJob, 7, $assocBuf, [uint32]$assocSize)",
    "[System.Runtime.InteropServices.Marshal]::FreeHGlobal($assocBuf)",
    "$tree = New-Object 'System.Collections.Generic.HashSet[int]'",
    "$assigned = New-Object 'System.Collections.Generic.HashSet[int]'",
    "$firstErr = 0",
    "if (Test-ProcessCreated $rootPid $minMs) { [void]$tree.Add($rootPid) }",
    "for ($pass = 0; $pass -lt 6; $pass++) {",
    "  $added = 0",
    "  $edges = Get-SnapEdges",
    "  foreach ($pair in $edges) {",
    "    $p = $pair[0]; $pp = $pair[1]",
    "    if (-not $tree.Contains($p) -and ($pp -eq $rootPid -or $tree.Contains($pp))) {",
    "      if (Test-ProcessCreated $p $minMs) { [void]$tree.Add($p); $added++ }",
    "    }",
    "  }",
    "  $treeArr = New-Object 'int[]' $tree.Count",
    "  $tree.CopyTo($treeArr)",
    "  foreach ($p in $treeArr) {",
    "    if ($assigned.Contains($p)) { continue }",
    "    $hp = $K::OpenProcess(0x1101, $false, $p)",
    "    if ($hp -ne [IntPtr]::Zero) {",
    "      $ec = [uint32]0",
    "      if ($K::GetExitCodeProcess($hp, [ref]$ec) -and $ec -eq 259) {",
    "        if ($K::AssignProcessToJobObject($hJob, $hp)) { [void]$assigned.Add($p) }",
    "        else {",
    "          $lastErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()",
    "          if ($firstErr -eq 0 -and $lastErr -ne 0) { $firstErr = $lastErr }",
    "        }",
    "      }",
    "      $K::CloseHandle($hp) | Out-Null",
    "    }",
    "  }",
    "  if ($added -eq 0) { break }",
    "}",
    "if ($assigned.Count -eq 0) {",
    "  $st = if ($firstErr -ne 0) { 'ASSIGN_FAILED' } else { 'DEAD_BEFORE_ASSIGN' }",
    "  $readyJson = '{\"status\":\"' + $st + '\",\"pinPid\":' + $PID + ',\"err\":' + $firstErr + ',\"assignedPids\":[]}'",
    "  Write-Atomic $readyTmpPath $readyPath $readyJson",
    "  $K::CloseHandle($iocp) | Out-Null",
    "  $K::CloseHandle($hJob) | Out-Null",
    "  exit 0",
    "}",
    "$assignedArr = New-Object 'int[]' $assigned.Count",
    "$assigned.CopyTo($assignedArr)",
    "$observed = New-Object 'System.Collections.Generic.HashSet[int]'",
    "foreach ($ap in $assignedArr) { [void]$observed.Add($ap) }",
    "$lastStateSig = ''",
    "function Sync-JobState([int[]]$liveArr, [bool]$isEmpty) {",
    "  foreach ($lp in $liveArr) { [void]$observed.Add($lp) }",
    "  $obsArr = New-Object 'int[]' $observed.Count",
    "  $observed.CopyTo($obsArr)",
    "  [Array]::Sort($liveArr)",
    "  [Array]::Sort($obsArr)",
    "  $sig = ($liveArr -join ',') + '|' + ($obsArr -join ',') + '|' + $isEmpty",
    "  if ($sig -eq $script:lastStateSig) { return }",
    "  $script:lastStateSig = $sig",
    "  $empStr = if ($isEmpty) { 'true' } else { 'false' }",
    "  $stJson = $statePrefix + '\"pinPid\":' + $PID + ',\"livePids\":[' + ($liveArr -join ',') + '],\"observedPids\":[' + ($obsArr -join ',') + '],\"empty\":' + $empStr + ',\"updatedAt\":\"' + [DateTime]::UtcNow.ToString('o') + '\"}'",
    "  Write-Atomic $stateTmpPath $statePath $stJson",
    "}",
    "Sync-JobState $assignedArr $false",
    "$readyJson = '{\"status\":\"ASSIGNED\",\"pinPid\":' + $PID + ',\"err\":0,\"assignedPids\":[' + ($assignedArr -join ',') + ']}'",
    "Write-Atomic $readyTmpPath $readyPath $readyJson",
    "$n = [uint32]0; $key = [UIntPtr]::Zero; $ov = [IntPtr]::Zero",
    "while ($true) {",
    "  $aliveNow = Get-AliveJobPids $hJob",
    "  if ($aliveNow.Length -eq 0) { break }",
    "  Sync-JobState $aliveNow $false",
    "  $gOk = $K::GetQueuedCompletionStatus($iocp, [ref]$n, [ref]$key, [ref]$ov, 500)",
    "  if ($gOk) {",
    "    if ($n -eq 4) { break }",
    "    if ($n -eq 6) { $np = [int]$ov.ToInt64(); if ($np -gt 0) { [void]$observed.Add($np) } }",
    "  }",
    "}",
    "Sync-JobState ([int[]]@()) $true",
    "$emptyJson = $emptyPrefix + '\"pinPid\":' + $PID + ',\"clearedAt\":\"' + [DateTime]::UtcNow.ToString('o') + '\"}'",
    "Write-Atomic $emptyTmpPath $emptyPath $emptyJson",
    "$K::CloseHandle($iocp) | Out-Null",
    "$K::CloseHandle($hJob) | Out-Null",
  ].join("\n");

  writeFileSync(monPs1Path, monScript, "utf8");

  const launchScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    `$monPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(monPs1Path)}'))`,
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    "$psi.FileName = ($env:WINDIR + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')",
    "$psi.Arguments = ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"' + $monPath + '\"')",
    "$psi.UseShellExecute = $true",
    "$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden",
    "$p = [System.Diagnostics.Process]::Start($psi)",
    "[Console]::Out.WriteLine($p.Id)",
  ].join("\n");
  const launchEnc = Buffer.from(launchScript, "utf16le").toString("base64");

  return new Promise<BoundJobPinRecord>((resolvePin) => {
    let settled = false;
    let launchedPid: number | null = null;
    let pollTimer: NodeJS.Timeout | null = null;

    const cleanupStaging = () => {
      try {
        rmSync(pinStagingDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup race */
      }
    };

    const finish = (rec: BoundJobPinRecord) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (pollTimer) clearTimeout(pollTimer);
      cleanupStaging();
      resolvePin(rec);
    };

    const failRecord = (pinError: string): BoundJobPinRecord => ({
      schemaVersion: 1,
      projectId: input.projectId,
      jobId: input.jobId,
      runId: input.runId,
      attempt: input.attempt,
      ownerToken: input.ownerToken,
      sessionId: input.sessionId,
      jobObjectName,
      pinned: false,
      exitedBeforeAssign: false,
      pinPid: launchedPid,
      childPid: input.childPid,
      assignedPids: [],
      pinError,
      recordedAt: new Date().toISOString(),
    });

    const overallTimer = setTimeout(() => {
      finish(failRecord("pin helper timed out before initial confirmation"));
    }, 15_000);

    const pollReady = () => {
      if (settled) return;
      if (existsSync(readyPath)) {
        try {
          const msg = JSON.parse(readFileSync(readyPath, "utf8")) as {
            status?: string;
            pinPid?: number;
            err?: number;
            assignedPids?: number[];
          };
          const assignedPids = Array.isArray(msg.assignedPids)
            ? msg.assignedPids.filter((x) => isPositiveInt(x))
            : [];
          const resolvedPinPid = isPositiveInt(msg.pinPid) ? msg.pinPid : launchedPid;
          if (msg.status === "ASSIGNED") {
            finish({
              schemaVersion: 1,
              projectId: input.projectId,
              jobId: input.jobId,
              runId: input.runId,
              attempt: input.attempt,
              ownerToken: input.ownerToken,
              sessionId: input.sessionId,
              jobObjectName,
              pinned: true,
              exitedBeforeAssign: false,
              pinPid: resolvedPinPid,
              childPid: input.childPid,
              assignedPids,
              recordedAt: new Date().toISOString(),
            });
            return;
          }
          if (msg.status === "DEAD_BEFORE_ASSIGN") {
            finish({
              schemaVersion: 1,
              projectId: input.projectId,
              jobId: input.jobId,
              runId: input.runId,
              attempt: input.attempt,
              ownerToken: input.ownerToken,
              sessionId: input.sessionId,
              jobObjectName,
              pinned: false,
              exitedBeforeAssign: true,
              pinPid: resolvedPinPid,
              childPid: input.childPid,
              assignedPids: [],
              recordedAt: new Date().toISOString(),
            });
            return;
          }
          finish({
            ...failRecord(`AssignProcessToJobObject failed with Win32 error ${msg.err ?? "unknown"}`),
            pinPid: resolvedPinPid,
          });
          return;
        } catch {
          // Wait one more poll tick if reader raced before move settled.
        }
      }
      pollTimer = setTimeout(pollReady, 20);
    };

    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", launchEnc],
      { windowsHide: true, encoding: "utf8", timeout: 15_000 },
      (err, stdout) => {
        if (settled) return;
        const pidNum = Number(String(stdout ?? "").trim());
        if (Number.isInteger(pidNum) && pidNum > 0) {
          launchedPid = pidNum;
        }
        if (err && launchedPid === null && !existsSync(readyPath)) {
          finish(failRecord(err.message));
          return;
        }
        pollReady();
      },
    );
  });
}

export function readBoundJobPinRecord(
  artifactRoot: string,
  expected: {
    projectId: string;
    jobId: string;
    runId: string;
    attempt: number;
    ownerToken: string;
    sessionId: string;
  },
): { present: boolean; valid: boolean; record: BoundJobPinRecord | null } {
  const pinPath = join(artifactRoot, "job-pin.json");
  if (!existsSync(pinPath)) {
    return { present: false, valid: true, record: null };
  }
  try {
    const raw = JSON.parse(readFileSync(pinPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { present: true, valid: false, record: null };
    }
    const rec = raw as Record<string, unknown>;
    const expectedJobName = computeRunJobObjectName(expected);
    if (
      rec.schemaVersion !== 1 ||
      rec.projectId !== expected.projectId ||
      rec.jobId !== expected.jobId ||
      rec.runId !== expected.runId ||
      rec.attempt !== expected.attempt ||
      rec.ownerToken !== expected.ownerToken ||
      rec.sessionId !== expected.sessionId ||
      rec.jobObjectName !== expectedJobName ||
      typeof rec.pinned !== "boolean" ||
      typeof rec.exitedBeforeAssign !== "boolean" ||
      !isPositiveInt(rec.childPid) ||
      !Array.isArray(rec.assignedPids) ||
      !rec.assignedPids.every(isPositiveInt) ||
      typeof rec.recordedAt !== "string"
    ) {
      return { present: true, valid: false, record: null };
    }
    return {
      present: true,
      valid: true,
      record: {
        schemaVersion: 1,
        projectId: rec.projectId,
        jobId: rec.jobId,
        runId: rec.runId,
        attempt: rec.attempt,
        ownerToken: rec.ownerToken,
        sessionId: rec.sessionId,
        jobObjectName: rec.jobObjectName,
        pinned: rec.pinned,
        exitedBeforeAssign: rec.exitedBeforeAssign,
        ...(typeof rec.preStartCaptured === "boolean" ? { preStartCaptured: rec.preStartCaptured } : {}),
        pinPid: isPositiveInt(rec.pinPid) ? rec.pinPid : null,
        childPid: rec.childPid,
        assignedPids: rec.assignedPids,
        ...(typeof rec.pinError === "string" ? { pinError: rec.pinError } : {}),
        recordedAt: rec.recordedAt,
      },
    };
  } catch {
    return { present: true, valid: false, record: null };
  }
}

export function readBoundJobEmptyRecord(
  artifactRoot: string,
  expected: {
    projectId: string;
    jobId: string;
    runId: string;
    attempt: number;
    ownerToken: string;
    sessionId: string;
    jobObjectName: string;
  },
): { present: boolean; valid: boolean; record: BoundJobEmptyRecord | null } {
  const emptyPath = join(artifactRoot, "job-empty.json");
  if (!existsSync(emptyPath)) {
    return { present: false, valid: true, record: null };
  }
  try {
    const raw = JSON.parse(readFileSync(emptyPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { present: true, valid: false, record: null };
    }
    const rec = raw as Record<string, unknown>;
    if (
      rec.schemaVersion !== 1 ||
      rec.projectId !== expected.projectId ||
      rec.jobId !== expected.jobId ||
      rec.runId !== expected.runId ||
      rec.attempt !== expected.attempt ||
      rec.ownerToken !== expected.ownerToken ||
      rec.sessionId !== expected.sessionId ||
      rec.jobObjectName !== expected.jobObjectName ||
      !isPositiveInt(rec.pinPid) ||
      rec.clearedByKernelZero !== true ||
      typeof rec.clearedAt !== "string"
    ) {
      return { present: true, valid: false, record: null };
    }
    return {
      present: true,
      valid: true,
      record: {
        schemaVersion: 1,
        projectId: rec.projectId,
        jobId: rec.jobId,
        runId: rec.runId,
        attempt: rec.attempt,
        ownerToken: rec.ownerToken,
        sessionId: rec.sessionId,
        jobObjectName: rec.jobObjectName,
        pinPid: rec.pinPid,
        clearedByKernelZero: true,
        clearedAt: rec.clearedAt,
      },
    };
  } catch {
    return { present: true, valid: false, record: null };
  }
}

export function readBoundJobStateRecord(
  artifactRoot: string,
  expected: {
    projectId: string;
    jobId: string;
    runId: string;
    attempt: number;
    ownerToken: string;
    sessionId: string;
    jobObjectName: string;
    pinPid?: number | null;
  },
): { present: boolean; valid: boolean; record: BoundJobStateRecord | null } {
  const statePath = join(artifactRoot, "job-state.json");
  if (!existsSync(statePath)) {
    return { present: false, valid: true, record: null };
  }
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { present: true, valid: false, record: null };
    }
    const rec = raw as Record<string, unknown>;
    if (
      rec.schemaVersion !== 1 ||
      rec.projectId !== expected.projectId ||
      rec.jobId !== expected.jobId ||
      rec.runId !== expected.runId ||
      rec.attempt !== expected.attempt ||
      rec.ownerToken !== expected.ownerToken ||
      rec.sessionId !== expected.sessionId ||
      rec.jobObjectName !== expected.jobObjectName ||
      !isPositiveInt(rec.pinPid) ||
      (expected.pinPid !== null && expected.pinPid !== undefined && rec.pinPid !== expected.pinPid) ||
      !Array.isArray(rec.livePids) ||
      !rec.livePids.every(isPositiveInt) ||
      !Array.isArray(rec.observedPids) ||
      !rec.observedPids.every(isPositiveInt) ||
      typeof rec.empty !== "boolean" ||
      typeof rec.updatedAt !== "string"
    ) {
      return { present: true, valid: false, record: null };
    }
    return {
      present: true,
      valid: true,
      record: {
        schemaVersion: 1,
        projectId: rec.projectId,
        jobId: rec.jobId,
        runId: rec.runId,
        attempt: rec.attempt,
        ownerToken: rec.ownerToken,
        sessionId: rec.sessionId,
        jobObjectName: rec.jobObjectName,
        pinPid: rec.pinPid,
        livePids: rec.livePids,
        observedPids: rec.observedPids,
        empty: rec.empty,
        updatedAt: rec.updatedAt,
      },
    };
  } catch {
    return { present: true, valid: false, record: null };
  }
}

export function readBoundOccupancyRecord(
  artifactRoot: string,
  expected: {
    projectId: string;
    jobId: string;
    runId: string;
    attempt: number;
    ownerToken: string;
    sessionId: string;
  },
): { present: boolean; valid: boolean; record: BoundOccupancyRecord | null } {
  const occupancyPath = join(artifactRoot, "occupancy.json");
  if (!existsSync(occupancyPath)) {
    return { present: false, valid: true, record: null };
  }
  try {
    const raw = JSON.parse(readFileSync(occupancyPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { present: true, valid: false, record: null };
    }
    const rec = raw as Record<string, unknown>;
    if (
      rec.schemaVersion !== 1 ||
      rec.projectId !== expected.projectId ||
      rec.jobId !== expected.jobId ||
      rec.runId !== expected.runId ||
      rec.attempt !== expected.attempt ||
      rec.ownerToken !== expected.ownerToken ||
      rec.sessionId !== expected.sessionId ||
      !["win32_job_object", "process_tree_fallback", "no_os_child"].includes(String(rec.ownershipEvidenceSource)) ||
      (rec.jobObjectName !== null && typeof rec.jobObjectName !== "string") ||
      !Array.isArray(rec.observedOwnedPids) ||
      !Array.isArray(rec.trackedEntries) ||
      typeof rec.cleared !== "boolean" ||
      typeof rec.updatedAt !== "string"
    ) {
      return { present: true, valid: false, record: null };
    }
    const observedOwnedPids: number[] = [];
    for (const item of rec.observedOwnedPids) {
      if (!isPositiveInt(item)) {
        return { present: true, valid: false, record: null };
      }
      observedOwnedPids.push(item);
    }
    const trackedEntries: BoundOccupancyEntry[] = [];
    for (const item of rec.trackedEntries) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { present: true, valid: false, record: null };
      }
      const entry = item as Record<string, unknown>;
      if (
        !isPositiveInt(entry.pid) ||
        typeof entry.ppid !== "number" ||
        !Number.isInteger(entry.ppid) ||
        entry.ppid < 0 ||
        typeof entry.startedMs !== "number" ||
        !Number.isFinite(entry.startedMs) ||
        entry.startedMs < 0
      ) {
        return { present: true, valid: false, record: null };
      }
      trackedEntries.push({
        pid: entry.pid,
        ppid: entry.ppid,
        startedMs: entry.startedMs,
      });
    }
    return {
      present: true,
      valid: true,
      record: {
        schemaVersion: 1,
        projectId: rec.projectId,
        jobId: rec.jobId,
        runId: rec.runId,
        attempt: rec.attempt,
        ownerToken: rec.ownerToken,
        sessionId: rec.sessionId,
        ownershipEvidenceSource: rec.ownershipEvidenceSource as BoundOccupancyRecord["ownershipEvidenceSource"],
        jobObjectName: rec.jobObjectName === null ? null : String(rec.jobObjectName),
        observedOwnedPids,
        trackedEntries,
        cleared: rec.cleared,
        updatedAt: rec.updatedAt,
      },
    };
  } catch {
    return { present: true, valid: false, record: null };
  }
}

function writeBoundOccupancyRecord(artifactRoot: string, record: BoundOccupancyRecord): void {
  try {
    mkdirSync(artifactRoot, { recursive: true });
    const targetPath = join(artifactRoot, "occupancy.json");
    const tmpPath = join(artifactRoot, `occupancy.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(tmpPath, JSON.stringify(record, null, 2) + "\n", "utf8");
    renameSync(tmpPath, targetPath);
  } catch {
    /* best-effort persistence when writable */
  }
}

export function inspectQueueJobLiveStatus(
  dataPath: string,
  jobRow: Record<string, unknown>,
  options?: { ignoreSelfOwnerPid?: boolean; persistOccupancy?: boolean },
): {
  ownerAlive: boolean;
  osOccupancyKnown: boolean;
  osChildOrDescendantLive: boolean;
  canClearUnknown: boolean;
} {
  const ownerPid = typeof jobRow.owner_pid === "number" && Number.isInteger(jobRow.owner_pid) && jobRow.owner_pid > 0
    ? jobRow.owner_pid
    : null;
  const ignoreSelf = options?.ignoreSelfOwnerPid === true && ownerPid === process.pid;
  const ownerAlive = ownerPid !== null && !ignoreSelf && pidAlive(ownerPid);
  const stage = typeof jobRow.stage === "string" ? jobRow.stage : null;

  if (stage === "before_spawn" || stage === "after_claim") {
    return {
      ownerAlive,
      osOccupancyKnown: true,
      osChildOrDescendantLive: false,
      canClearUnknown: !ownerAlive,
    };
  }

  const projectId = String(jobRow.project_id ?? "");
  const jobId = String(jobRow.id ?? "");
  const runId = typeof jobRow.run_id === "string" ? jobRow.run_id : "";
  const attempt = Number(jobRow.attempt ?? 0);
  const ownerToken = String(jobRow.owner_token ?? "");
  const artifactRoot = runId ? join(dataPath, "runs", runId) : "";

  const boundOwner = runId
    ? readBoundOwnerRecord(artifactRoot, {
        projectId,
        jobId,
        runId,
        attempt,
        ownerToken,
        sessionId: typeof jobRow.session_id === "string" ? jobRow.session_id : null,
      })
    : null;

  if (!boundOwner) {
    return {
      ownerAlive,
      osOccupancyKnown: false,
      osChildOrDescendantLive: true,
      canClearUnknown: false,
    };
  }

  const identity = {
    projectId,
    jobId,
    runId,
    attempt,
    ownerToken,
    sessionId: boundOwner.sessionId,
  };

  if (!boundOwner.hasOsChild) {
    if (options?.persistOccupancy) {
      writeBoundOccupancyRecord(artifactRoot, {
        schemaVersion: 1,
        ...identity,
        ownershipEvidenceSource: "no_os_child",
        jobObjectName: null,
        observedOwnedPids: [],
        trackedEntries: [],
        cleared: !ownerAlive,
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      ownerAlive,
      osOccupancyKnown: true,
      osChildOrDescendantLive: false,
      canClearUnknown: !ownerAlive,
    };
  }

  if (boundOwner.childPid === null) {
    return {
      ownerAlive,
      osOccupancyKnown: false,
      osChildOrDescendantLive: true,
      canClearUnknown: false,
    };
  }

  const occState = readBoundOccupancyRecord(artifactRoot, identity);
  if (occState.present && !occState.valid) {
    return {
      ownerAlive,
      osOccupancyKnown: false,
      osChildOrDescendantLive: true,
      canClearUnknown: false,
    };
  }
  const existingOcc = occState.record;

  // Primary kernel-backed ownership path on Windows via bound Job Object + IOCP empty confirmation.
  if (process.platform === "win32") {
    const pinState = readBoundJobPinRecord(artifactRoot, identity);
    if (pinState.present && !pinState.valid) {
      return {
        ownerAlive,
        osOccupancyKnown: false,
        osChildOrDescendantLive: true,
        canClearUnknown: false,
      };
    }
    if (pinState.record) {
      const pinRec = pinState.record;
      if (!pinRec.pinned) {
        if (!pinRec.exitedBeforeAssign || pinRec.preStartCaptured === false) {
          return {
            ownerAlive,
            osOccupancyKnown: false,
            osChildOrDescendantLive: true,
            canClearUnknown: false,
          };
        }
        // childPid + entire pre-start Job tree exited cleanly before commit.
      } else {
        const stateBefore = readBoundJobStateRecord(artifactRoot, {
          ...identity,
          jobObjectName: pinRec.jobObjectName,
          pinPid: pinRec.pinPid,
        });
        if (stateBefore.present && !stateBefore.valid) {
          return {
            ownerAlive,
            osOccupancyKnown: false,
            osChildOrDescendantLive: true,
            canClearUnknown: false,
          };
        }

        const emptyBefore = readBoundJobEmptyRecord(artifactRoot, {
          ...identity,
          jobObjectName: pinRec.jobObjectName,
        });
        if (emptyBefore.present && !emptyBefore.valid) {
          return {
            ownerAlive,
            osOccupancyKnown: false,
            osChildOrDescendantLive: true,
            canClearUnknown: false,
          };
        }
        if (emptyBefore.record?.clearedByKernelZero) {
          const childStillLive = pidAlive(boundOwner.childPid);
          const cleared = !ownerAlive && !childStillLive;
          const observed = Array.from(
            new Set([
              ...(existingOcc?.observedOwnedPids ?? []),
              ...pinRec.assignedPids,
              ...(stateBefore.record?.observedPids ?? []),
              boundOwner.childPid,
            ]),
          ).sort((a, b) => a - b);
          if (options?.persistOccupancy) {
            writeBoundOccupancyRecord(artifactRoot, {
              schemaVersion: 1,
              ...identity,
              ownershipEvidenceSource: "win32_job_object",
              jobObjectName: pinRec.jobObjectName,
              observedOwnedPids: observed,
              trackedEntries: childStillLive ? [{ pid: boundOwner.childPid, ppid: 0, startedMs: 0 }] : [],
              cleared,
              updatedAt: new Date().toISOString(),
            });
          }
          return {
            ownerAlive,
            osOccupancyKnown: true,
            osChildOrDescendantLive: childStillLive,
            canClearUnknown: cleared,
          };
        }

        const pinAlive = pinRec.pinPid !== null && pidAlive(pinRec.pinPid);
        // Re-check job-empty.json in case the monitor wrote it and exited between checks.
        const emptyAfter = readBoundJobEmptyRecord(artifactRoot, {
          ...identity,
          jobObjectName: pinRec.jobObjectName,
        });
        if (emptyAfter.present && !emptyAfter.valid) {
          return {
            ownerAlive,
            osOccupancyKnown: false,
            osChildOrDescendantLive: true,
            canClearUnknown: false,
          };
        }
        if (emptyAfter.record?.clearedByKernelZero) {
          const childStillLive = pidAlive(boundOwner.childPid);
          const cleared = !ownerAlive && !childStillLive;
          const observed = Array.from(
            new Set([
              ...(existingOcc?.observedOwnedPids ?? []),
              ...pinRec.assignedPids,
              ...(stateBefore.record?.observedPids ?? []),
              boundOwner.childPid,
            ]),
          ).sort((a, b) => a - b);
          if (options?.persistOccupancy) {
            writeBoundOccupancyRecord(artifactRoot, {
              schemaVersion: 1,
              ...identity,
              ownershipEvidenceSource: "win32_job_object",
              jobObjectName: pinRec.jobObjectName,
              observedOwnedPids: observed,
              trackedEntries: childStillLive ? [{ pid: boundOwner.childPid, ppid: 0, startedMs: 0 }] : [],
              cleared,
              updatedAt: new Date().toISOString(),
            });
          }
          return {
            ownerAlive,
            osOccupancyKnown: true,
            osChildOrDescendantLive: childStillLive,
            canClearUnknown: cleared,
          };
        }

        if (!pinAlive) {
          // Monitor exited without writing bound job-empty.json confirmation: fail closed.
          return {
            ownerAlive,
            osOccupancyKnown: false,
            osChildOrDescendantLive: true,
            canClearUnknown: false,
          };
        }

        const liveCandidates = Array.from(
          new Set([
            boundOwner.childPid,
            ...pinRec.assignedPids,
            ...(stateBefore.record?.livePids ?? []),
            ...(existingOcc?.trackedEntries.map((entry) => entry.pid) ?? []),
          ]),
        ).filter((pid) => pid !== process.pid && pidAlive(pid));
        const observed = Array.from(
          new Set([
            ...(existingOcc?.observedOwnedPids ?? []),
            ...pinRec.assignedPids,
            ...(stateBefore.record?.observedPids ?? []),
            boundOwner.childPid,
            ...liveCandidates,
          ]),
        ).sort((a, b) => a - b);

        if (options?.persistOccupancy) {
          writeBoundOccupancyRecord(artifactRoot, {
            schemaVersion: 1,
            ...identity,
            ownershipEvidenceSource: "win32_job_object",
            jobObjectName: pinRec.jobObjectName,
            observedOwnedPids: observed,
            trackedEntries: liveCandidates.map((pid) => ({ pid, ppid: 0, startedMs: 0 })),
            cleared: false,
            updatedAt: new Date().toISOString(),
          });
        }
        return {
          ownerAlive,
          osOccupancyKnown: true,
          osChildOrDescendantLive: true,
          canClearUnknown: false,
        };
      }
    }
  }

  // Fallback (non-Windows POSIX or pre-existing unpinned/exitedBeforeAssign records):
  // strictly inspect real parent-child lineage from childPid and prior verified tracked entries only.
  const snapshot = listLiveProcessTreeSnapshot();
  if (!snapshot) {
    return {
      ownerAlive,
      osOccupancyKnown: false,
      osChildOrDescendantLive: true,
      canClearUnknown: false,
    };
  }

  const byPid = new Map<number, ProcessSnapshotRow>();
  const byParent = new Map<number, ProcessSnapshotRow[]>();
  for (const row of snapshot) {
    byPid.set(row.pid, row);
    let list = byParent.get(row.ppid);
    if (!list) {
      list = [];
      byParent.set(row.ppid, list);
    }
    list.push(row);
  }

  const startedMsRaw = Date.parse(boundOwner.startedAt);
  const jobStartedMs = Number.isFinite(startedMsRaw) ? startedMsRaw : Date.now();
  const observedPids = new Set<number>(existingOcc?.observedOwnedPids ?? []);
  observedPids.add(boundOwner.childPid);

  const matched = new Map<number, ProcessSnapshotRow>();
  const collectDescendants = (seedPid: number, minStarted: number) => {
    const visited = new Set<number>([seedPid]);
    const queue = [seedPid];
    while (queue.length > 0) {
      const parent = queue.shift()!;
      for (const child of byParent.get(parent) ?? []) {
        if (visited.has(child.pid) || child.pid === process.pid) continue;
        visited.add(child.pid);
        if (child.startedMs > 0 && child.startedMs < minStarted) {
          continue;
        }
        if (pidAlive(child.pid)) {
          matched.set(child.pid, child);
          observedPids.add(child.pid);
        }
        queue.push(child.pid);
      }
    }
  };

  for (const entry of existingOcc?.trackedEntries ?? []) {
    const liveRow = byPid.get(entry.pid);
    if (
      liveRow &&
      liveRow.pid !== process.pid &&
      liveRow.ppid === entry.ppid &&
      (entry.startedMs === 0 || liveRow.startedMs === 0 || Math.abs(liveRow.startedMs - entry.startedMs) <= 2_000) &&
      pidAlive(liveRow.pid)
    ) {
      matched.set(liveRow.pid, liveRow);
      observedPids.add(liveRow.pid);
      collectDescendants(liveRow.pid, jobStartedMs - 10_000);
    }
  }

  const directRoot = byPid.get(boundOwner.childPid);
  if (
    directRoot &&
    directRoot.pid !== process.pid &&
    (directRoot.startedMs === 0 || directRoot.startedMs >= jobStartedMs - 10_000) &&
    pidAlive(directRoot.pid)
  ) {
    matched.set(directRoot.pid, directRoot);
  }
  collectDescendants(boundOwner.childPid, jobStartedMs - 10_000);

  const childOrDescendantLive = matched.size > 0 || pidAlive(boundOwner.childPid);
  const trackedEntries: BoundOccupancyEntry[] = Array.from(matched.values())
    .sort((a, b) => a.pid - b.pid)
    .map((r) => ({ pid: r.pid, ppid: r.ppid, startedMs: r.startedMs }));
  const cleared = !ownerAlive && !childOrDescendantLive;

  if (options?.persistOccupancy) {
    writeBoundOccupancyRecord(artifactRoot, {
      schemaVersion: 1,
      ...identity,
      ownershipEvidenceSource: "process_tree_fallback",
      jobObjectName: null,
      observedOwnedPids: Array.from(observedPids).sort((a, b) => a - b),
      trackedEntries,
      cleared,
      updatedAt: new Date().toISOString(),
    });
  }

  return {
    ownerAlive,
    osOccupancyKnown: true,
    osChildOrDescendantLive: childOrDescendantLive,
    canClearUnknown: cleared,
  };
}

export async function waitAndInspectQueueJobLiveStatus(
  dataPath: string,
  jobRow: Record<string, unknown>,
  options?: { ignoreSelfOwnerPid?: boolean; persistOccupancy?: boolean },
): Promise<{
  ownerAlive: boolean;
  osOccupancyKnown: boolean;
  osChildOrDescendantLive: boolean;
  canClearUnknown: boolean;
}> {
  let latest = inspectQueueJobLiveStatus(dataPath, jobRow, options);
  if (latest.canClearUnknown || latest.ownerAlive || process.platform !== "win32") {
    return latest;
  }
  const runId = typeof jobRow.run_id === "string" ? jobRow.run_id : "";
  if (!runId) return latest;
  const projectId = String(jobRow.project_id ?? "");
  const jobId = String(jobRow.id ?? "");
  const attempt = Number(jobRow.attempt ?? 0);
  const ownerToken = String(jobRow.owner_token ?? "");
  const artifactRoot = join(dataPath, "runs", runId);
  const boundOwner = readBoundOwnerRecord(artifactRoot, {
    projectId,
    jobId,
    runId,
    attempt,
    ownerToken,
    sessionId: typeof jobRow.session_id === "string" ? jobRow.session_id : null,
  });
  if (!boundOwner || !boundOwner.hasOsChild || boundOwner.childPid === null) {
    return latest;
  }
  const identity = {
    projectId,
    jobId,
    runId,
    attempt,
    ownerToken,
    sessionId: boundOwner.sessionId,
  };
  const pinState = readBoundJobPinRecord(artifactRoot, identity);
  const pinRec = pinState.record;
  if (!pinState.valid || !pinRec || !pinRec.pinned || pinRec.pinPid === null) {
    return latest;
  }

  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline) {
    const emptyState = readBoundJobEmptyRecord(artifactRoot, {
      ...identity,
      jobObjectName: pinRec.jobObjectName,
    });
    if (emptyState.present && emptyState.valid && emptyState.record?.clearedByKernelZero) {
      return inspectQueueJobLiveStatus(dataPath, jobRow, options);
    }
    const jobState = readBoundJobStateRecord(artifactRoot, {
      ...identity,
      jobObjectName: pinRec.jobObjectName,
      pinPid: pinRec.pinPid,
    });
    const anyKnownAlive = [
      boundOwner.childPid,
      ...pinRec.assignedPids,
      ...(jobState.record?.livePids ?? []),
    ].some((pid) => pid !== process.pid && pidAlive(pid));
    if (anyKnownAlive || !pidAlive(pinRec.pinPid)) {
      return inspectQueueJobLiveStatus(dataPath, jobRow, options);
    }
    await delay(25);
    latest = inspectQueueJobLiveStatus(dataPath, jobRow, options);
    if (latest.canClearUnknown) {
      return latest;
    }
  }
  return latest;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

export function appendBounded(fd: number, chunk: Buffer, current: number): { bytes: number; keep: boolean } {
  const remaining = MAX_STREAM_BYTES - current;
  if (remaining <= 0) return { bytes: current, keep: false };
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  writeSync(fd, slice);
  return { bytes: current + slice.length, keep: slice.length === chunk.length };
}

/**
 * Terminates a managed process and its descendant process tree, confirming OS exit
 * without falling back to global name matching or bare foreign PID termination.
 */
export async function killProcessTree(pid: number | undefined, timeoutMs = 4_000): Promise<boolean> {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  const targetPid = pid as number;
  if (!pidAlive(targetPid)) return true;

  if (process.platform === "win32") {
    await new Promise<void>((resolveKill) => {
      const killer = spawn("taskkill", ["/PID", String(targetPid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => resolveKill());
      killer.on("close", () => resolveKill());
    });
  } else {
    try {
      process.kill(-targetPid, "SIGKILL");
    } catch {
      try {
        process.kill(targetPid, "SIGKILL");
      } catch {
        /* ignore if already exited */
      }
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(targetPid)) return true;
    await delay(25);
  }
  return !pidAlive(targetPid);
}

/**
 * Resolves args for a process invocation. Diagnostic invocations accept standard
 * identity flags when configured via resolver; explicit ProcessBackend uses exact args.
 */
export function startControlledProcess(options: {
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  artifactRoot: string;
  commandRecord?: Record<string, unknown>;
}): BackendHandle {
  const sessionId = randomUUID();
  mkdirSync(options.artifactRoot, { recursive: true });
  if (options.commandRecord) {
    const cmdPath = join(options.artifactRoot, "command.json");
    if (!existsSync(cmdPath)) {
      const pending = join(options.artifactRoot, `command.pending.${randomUUID()}.json`);
      writeFileSync(pending, JSON.stringify(options.commandRecord, null, 2));
      renameSync(pending, cmdPath);
    }
  }

  const stdoutFd = openSync(join(options.artifactRoot, "stdout.bin"), "w");
  const stderrFd = openSync(join(options.artifactRoot, "stderr.bin"), "w");
  let fdsClosed = false;
  const closeFds = () => {
    if (fdsClosed) return;
    fdsClosed = true;
    try { closeSync(stdoutFd); } catch { /* ignore */ }
    try { closeSync(stderrFd); } catch { /* ignore */ }
  };

  let stdoutBytes = 0;
  let stderrBytes = 0;
  let cancelRequested = false;
  let timedOut = false;
  let exited = false;
  let killConfirmed = false;
  let spawnError: Error | null = null;
  let child: ChildProcess;

  try {
    child = spawn(options.executable, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    closeFds();
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      sessionId,
      finished: Promise.resolve({ state: "failed", exitCode: null, endReason: `spawn error: ${errMsg}` }),
      cancel: async () => ({ confirmed: true }),
      probe: async () => ({ running: false, identityConfirmed: false }),
    };
  }

  const childPid = child.pid;
  let resolveClosed!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const childClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => {
    resolveClosed = r;
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    const res = appendBounded(stdoutFd, chunk, stdoutBytes);
    stdoutBytes = res.bytes;
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const res = appendBounded(stderrFd, chunk, stderrBytes);
    stderrBytes = res.bytes;
  });
  child.on("error", (err) => {
    spawnError = err;
    exited = true;
    resolveClosed({ code: null, signal: null });
  });
  child.on("close", (code, signal) => {
    exited = true;
    resolveClosed({ code, signal });
  });

  let killPromise: Promise<boolean> | null = null;
  const terminateTreeAndConfirm = (): Promise<boolean> => {
    if (!killPromise) {
      killPromise = (async () => {
        if (exited && !pidAlive(childPid)) {
          killConfirmed = true;
          return true;
        }
        const treeKilled = await killProcessTree(childPid, 4_000);
        if (!exited) {
          await Promise.race([childClosed, delay(1_500)]);
        }
        const confirmed = treeKilled && exited && !pidAlive(childPid);
        killConfirmed = confirmed;
        return confirmed;
      })();
    }
    return killPromise;
  };

  const timer = setTimeout(() => {
    timedOut = true;
    void terminateTreeAndConfirm();
  }, options.timeoutMs);
  timer.unref?.();

  const finished: Promise<BackendResult> = (async () => {
    try {
      const closed = await childClosed;
      clearTimeout(timer);
      closeFds();
      const currentSpawnError = spawnError as Error | null;
      if (currentSpawnError) {
        return { state: "failed", exitCode: null, endReason: `spawn error: ${currentSpawnError.message}` };
      }
      if (cancelRequested) {
        const confirmed = killConfirmed || await terminateTreeAndConfirm();
        return confirmed
          ? { state: "cancelled", exitCode: null, endReason: "cancelled" }
          : { state: "interrupted_unknown", exitCode: null, endReason: "unconfirmed cancellation" };
      }
      if (timedOut) {
        const confirmed = killConfirmed || await terminateTreeAndConfirm();
        return confirmed
          ? { state: "timed_out", exitCode: null, endReason: "timeout" }
          : { state: "interrupted_unknown", exitCode: null, endReason: "unconfirmed timeout termination" };
      }
      if (closed.code === 0) {
        return { state: "succeeded", exitCode: 0, endReason: "completed" };
      }
      return {
        state: "failed",
        exitCode: closed.code,
        endReason: closed.code === null ? `signal:${closed.signal ?? "unknown"}` : "non-zero exit",
      };
    } catch {
      clearTimeout(timer);
      closeFds();
      return { state: "interrupted_unknown", exitCode: null, endReason: "process completion failed" };
    }
  })();

  return {
    sessionId,
    pid: childPid,
    finished,
    async cancel(): Promise<{ confirmed: boolean }> {
      cancelRequested = true;
      clearTimeout(timer);
      const confirmed = await terminateTreeAndConfirm();
      if (confirmed) {
        await Promise.race([finished, delay(500)]);
      }
      return { confirmed };
    },
    async probe(): Promise<{ running: boolean; identityConfirmed: boolean }> {
      if (typeof childPid !== "number" || childPid <= 0) {
        return { running: false, identityConfirmed: false };
      }
      const alive = !exited && pidAlive(childPid);
      return { running: alive, identityConfirmed: true };
    },
  };
}

export function buildSafeDiagnosticEnvironment(extraEnv: Record<string, string> = {}): Record<string, string> {
  const allowed = ["PATH", "Path", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"];
  const env: Record<string, string> = {};
  for (const key of allowed) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  return { ...env, ...extraEnv };
}

export function createLocalDiagnosticBackend(
  workspaceRoot: string,
  options: { extraEnv?: Record<string, string>; timeoutMs?: number } = {},
): InternalCommandPreparableBackend {
  const diagnosticPath = resolve(import.meta.dirname, "diagnostic.ts");
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS;
  const buildSpec = (context: BackendContext) => ({
    executable: process.execPath,
    args: [
      diagnosticPath,
      "--project-id", context.projectId,
      "--task-id", context.taskId,
      "--round-id", context.roundId,
    ],
    cwd: workspaceRoot,
    env: buildSafeDiagnosticEnvironment(options.extraEnv),
  });
  return {
    id: DEFAULT_LOCAL_BACKEND_ID,
    version: DEFAULT_LOCAL_BACKEND_VERSION,
    [INTERNAL_PREPARE_COMMAND](context: BackendContext): PreparedCommandSpec {
      return prepareOsCommandSpec(buildSpec(context));
    },
    async start(context: BackendContext): Promise<BackendHandle> {
      const spec = buildSpec(context);
      return startControlledProcess({
        executable: spec.executable,
        args: spec.args,
        cwd: spec.cwd,
        env: spec.env,
        timeoutMs,
        artifactRoot: context.artifactRoot,
      });
    },
  };
}

export function assertValidBackendRegistry(backends: readonly Backend[]): Map<string, Backend> {
  const registry = new Map<string, Backend>();
  for (const backend of backends) {
    if (
      !backend ||
      typeof backend !== "object" ||
      typeof backend.id !== "string" ||
      !backend.id.trim() ||
      typeof backend.version !== "string" ||
      !backend.version.trim() ||
      typeof backend.start !== "function"
    ) {
      throw new QueueError("INVALID_INPUT", "invalid backend registration");
    }
    const key = `${backend.id}\0${backend.version}`;
    if (registry.has(key)) {
      throw new QueueError("INVALID_INPUT", `duplicate backend registration '${backend.id}@${backend.version}'`);
    }
    registry.set(key, backend);
  }
  return registry;
}
