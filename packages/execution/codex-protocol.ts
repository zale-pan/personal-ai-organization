import { extname, isAbsolute, resolve } from "node:path";

export const CODEX_BACKEND_ID = "codex-app-server";
export const CODEX_BACKEND_VERSION = "0.169.0-alpha.11.1-adapter.1";
export const EXPECTED_CODEX_CLI_VERSION = "0.169.0-alpha.11.1";

export const DEFAULT_CODEX_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_CODEX_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_CODEX_TURN_TIMEOUT_MS = 180_000;
export const MAX_CODEX_TURN_TIMEOUT_MS = 180_000;
export const CODEX_INTERRUPT_WAIT_MS = 15_000;

export type CodexSandboxMode = "read-only" | "workspace-write";
export type CodexApprovalPolicy = "on-request" | "untrusted";
export type CodexApprovalKind = "command" | "file" | "permissions";
export type CodexApprovalDecision = "accept" | "decline" | "cancel";

export interface EffectiveAgentPolicy {
  roleKind: "implementation" | "review" | "discussion";
  purpose?: "execute" | "planning";
  sandbox: CodexSandboxMode;
  sandboxPolicyType: "workspaceWrite" | "readOnly";
  writableRoot: string;
  networkAccess: false;
  approvalPolicy: CodexApprovalPolicy;
  approvalsReviewer: "user";
}

export function resolveEffectiveAgentPolicy(
  roleKind: "implementation" | "review" | "discussion",
  writableRoot: string,
  purpose: "execute" | "planning" = "execute",
): EffectiveAgentPolicy {
  if (purpose === "planning") {
    return {
      roleKind,
      purpose: "planning",
      sandbox: "read-only",
      sandboxPolicyType: "readOnly",
      writableRoot,
      networkAccess: false,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    };
  }
  if (roleKind === "implementation") {
    return {
      roleKind: "implementation",
      sandbox: "workspace-write",
      sandboxPolicyType: "workspaceWrite",
      writableRoot,
      networkAccess: false,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    };
  }
  return {
    roleKind,
    sandbox: "read-only",
    sandboxPolicyType: "readOnly",
    writableRoot,
    networkAccess: false,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  };
}

export type JsonRpcId = string | number;

export type ClassifiedRpcFrame =
  | {
      kind: "response";
      id: JsonRpcId | null;
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    }
  | {
      kind: "request";
      id: JsonRpcId;
      method: string;
      params: Record<string, unknown>;
    }
  | {
      kind: "notification";
      method: string;
      params: Record<string, unknown>;
    };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function pathEqualsCaseAware(a: string, b: string): boolean {
  const normA = resolve(a).replace(/[\\/]+$/, "");
  const normB = resolve(b).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

export function pathIsInsideOrEqual(target: string, root: string): boolean {
  const normTarget = resolve(target).replace(/[\\/]+$/, "");
  const normRoot = resolve(root).replace(/[\\/]+$/, "");
  if (process.platform === "win32") {
    const t = normTarget.toLowerCase();
    const r = normRoot.toLowerCase();
    return t === r || t.startsWith(`${r}\\`);
  }
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

export function parseCliVersion(stdout: string): string {
  const firstLine = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  return firstLine.replace(/^codex-cli\s+/i, "").trim();
}

export class JsonRpcLineParser {
  private buffer = "";

  push(chunk: string | Buffer): Array<{ ok: true; frame: ClassifiedRpcFrame } | { ok: false; rawLine: string; reason: string }> {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const out: Array<{ ok: true; frame: ClassifiedRpcFrame } | { ok: false; rawLine: string; reason: string }> = [];
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.trim()) continue;
      out.push(this.parseLine(line));
    }
    return out;
  }

  flushRemainder(): Array<{ ok: true; frame: ClassifiedRpcFrame } | { ok: false; rawLine: string; reason: string }> {
    const line = this.buffer.replace(/\r$/, "");
    this.buffer = "";
    if (!line.trim()) return [];
    return [this.parseLine(line)];
  }

  private parseLine(line: string): { ok: true; frame: ClassifiedRpcFrame } | { ok: false; rawLine: string; reason: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      return {
        ok: false,
        rawLine: line.slice(0, 512),
        reason: `malformed JSON frame: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      return { ok: true, frame: classifyRpcFrame(parsed) };
    } catch (err) {
      return {
        ok: false,
        rawLine: line.slice(0, 512),
        reason: `invalid JSON-RPC envelope: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

export function classifyRpcFrame(raw: unknown): ClassifiedRpcFrame {
  if (!isPlainObject(raw)) {
    throw new Error("RPC frame must be an object");
  }
  const hasId = Object.prototype.hasOwnProperty.call(raw, "id");
  const hasMethod = Object.prototype.hasOwnProperty.call(raw, "method");
  const hasResult = Object.prototype.hasOwnProperty.call(raw, "result");
  const hasError = Object.prototype.hasOwnProperty.call(raw, "error");

  if (hasMethod) {
    if (typeof raw.method !== "string" || raw.method.trim().length === 0) {
      throw new Error("RPC method must be a non-empty string");
    }
    const rawParams = raw.params === undefined ? {} : raw.params;
    if (!isPlainObject(rawParams)) {
      throw new Error(`RPC params for '${raw.method}' must be an object`);
    }
    if (hasId) {
      if (typeof raw.id !== "string" && (typeof raw.id !== "number" || !Number.isFinite(raw.id))) {
        throw new Error(`RPC request id for '${raw.method}' must be string or number`);
      }
      return {
        kind: "request",
        id: raw.id,
        method: raw.method,
        params: rawParams,
      };
    }
    return {
      kind: "notification",
      method: raw.method,
      params: rawParams,
    };
  }

  if (!hasId || (!hasResult && !hasError) || (hasResult && hasError)) {
    throw new Error("RPC response must have id and exclusively result or error");
  }
  const id = raw.id;
  if (id !== null && typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id))) {
    throw new Error("RPC response id must be string, number, or null");
  }
  if (hasError) {
    if (!isPlainObject(raw.error) || typeof raw.error.message !== "string") {
      throw new Error("RPC error payload must be an object with message");
    }
    const code = typeof raw.error.code === "number" && Number.isFinite(raw.error.code) ? raw.error.code : -32000;
    return {
      kind: "response",
      id,
      error: { code, message: raw.error.message, data: raw.error.data },
    };
  }
  return {
    kind: "response",
    id,
    result: raw.result,
  };
}

export function buildInitializeParams() {
  return {
    clientInfo: {
      name: "personal_agent",
      title: "Personal Agent Local Execution",
      version: CODEX_BACKEND_VERSION,
    },
    capabilities: {
      experimentalApi: false,
      explicitGatewayOauth: false,
      extensions: null,
    },
  };
}

export function validateInitializeResponse(result: unknown): { userAgent: string } {
  if (!isPlainObject(result) || typeof result.userAgent !== "string" || result.userAgent.trim().length === 0) {
    throw new Error("invalid initialize response: missing userAgent");
  }
  return { userAgent: result.userAgent };
}

export function validateGetAccountResponse(result: unknown): {
  authenticated: boolean;
  accountType: string | null;
  requiresOpenaiAuth: boolean;
} {
  if (!isPlainObject(result) || typeof result.requiresOpenaiAuth !== "boolean") {
    throw new Error("invalid account/read response: missing requiresOpenaiAuth");
  }
  if (result.account === null || result.account === undefined) {
    return {
      authenticated: !result.requiresOpenaiAuth,
      accountType: null,
      requiresOpenaiAuth: result.requiresOpenaiAuth,
    };
  }
  if (!isPlainObject(result.account) || typeof result.account.type !== "string" || result.account.type.length === 0) {
    throw new Error("invalid account/read response: malformed account descriptor");
  }
  return {
    authenticated: true,
    accountType: result.account.type,
    requiresOpenaiAuth: result.requiresOpenaiAuth,
  };
}

export function buildThreadStartParams(input: {
  cwd: string;
  model: string;
  policy: EffectiveAgentPolicy;
}) {
  return {
    model: input.model,
    cwd: input.cwd,
    approvalPolicy: input.policy.approvalPolicy,
    approvalsReviewer: "user" as const,
    sandbox: input.policy.sandbox,
    ephemeral: false,
  };
}

export function buildThreadResumeParams(input: {
  threadId: string;
  cwd: string;
  model: string;
  policy: EffectiveAgentPolicy;
}) {
  return {
    threadId: input.threadId,
    model: input.model,
    cwd: input.cwd,
    approvalPolicy: input.policy.approvalPolicy,
    approvalsReviewer: "user" as const,
    sandbox: input.policy.sandbox,
  };
}

export function validateThreadPolicyResponse(
  result: unknown,
  expected: { cwd: string; model: string; policy: EffectiveAgentPolicy; expectedThreadId?: string },
): { threadId: string; model: string; cwd: string; threadPath?: string } {
  if (!isPlainObject(result) || !isPlainObject(result.thread)) {
    throw new Error("invalid thread response: missing thread object");
  }
  const thread = result.thread;
  if (typeof thread.id !== "string" || thread.id.trim().length === 0) {
    throw new Error("invalid thread response: missing thread.id");
  }
  if (expected.expectedThreadId && thread.id !== expected.expectedThreadId) {
    throw new Error(`resumed thread mismatch: expected '${expected.expectedThreadId}', got '${thread.id}'`);
  }
  if (typeof result.cwd !== "string" || !pathEqualsCaseAware(result.cwd, expected.cwd)) {
    throw new Error(`thread cwd '${String(result.cwd)}' disagrees with bound candidate '${expected.cwd}'`);
  }
  if (typeof thread.cwd !== "string" || !pathEqualsCaseAware(thread.cwd, expected.cwd)) {
    throw new Error(`thread.cwd '${String(thread.cwd)}' disagrees with bound candidate '${expected.cwd}'`);
  }
  if (typeof result.model !== "string" || result.model.trim().length === 0) {
    throw new Error("invalid thread response: missing model");
  }
  if (result.model !== expected.model) {
    throw new Error(`thread model '${result.model}' disagrees with requested '${expected.model}'`);
  }
  if (result.approvalsReviewer !== "user") {
    throw new Error(`unsafe approvalsReviewer returned: '${String(result.approvalsReviewer)}'`);
  }
  if (result.approvalPolicy !== "on-request" && result.approvalPolicy !== "untrusted") {
    throw new Error(`unsafe approvalPolicy returned: '${String(result.approvalPolicy)}'`);
  }
  if (!isPlainObject(result.sandbox) || typeof result.sandbox.type !== "string") {
    throw new Error("invalid thread response: missing sandbox object");
  }
  const sandboxType = result.sandbox.type;
  if (sandboxType === "dangerFullAccess" || sandboxType === "externalSandbox") {
    throw new Error(`unsafe sandbox policy returned: '${sandboxType}'`);
  }
  if (result.sandbox.networkAccess === true || result.sandbox.networkAccess === "enabled") {
    throw new Error("unsafe sandbox policy: networkAccess unexpectedly enabled");
  }
  if (expected.policy.sandboxPolicyType === "readOnly") {
    if (sandboxType !== "readOnly") {
      throw new Error(`read-only role received incompatible sandbox '${sandboxType}'`);
    }
  } else {
    if (sandboxType !== "workspaceWrite") {
      throw new Error(`implementation role received incompatible sandbox '${sandboxType}'`);
    }
    if (Array.isArray(result.sandbox.writableRoots)) {
      for (const root of result.sandbox.writableRoots) {
        if (typeof root !== "string" || !pathIsInsideOrEqual(root, expected.cwd)) {
          throw new Error(`sandbox writableRoot '${String(root)}' escapes candidate '${expected.cwd}'`);
        }
      }
    }
  }
  return {
    threadId: thread.id,
    model: result.model,
    cwd: result.cwd,
    ...(typeof thread.path === "string" && thread.path.trim().length > 0
      ? { threadPath: thread.path.trim() }
      : {}),
  };
}

export function buildTurnStartParams(input: {
  threadId: string;
  prompt: string;
  cwd: string;
  model: string;
  effort?: string | null;
  policy: EffectiveAgentPolicy;
}) {
  return {
    threadId: input.threadId,
    input: [
      {
        type: "text" as const,
        text: input.prompt,
        text_elements: [],
      },
    ],
    cwd: input.cwd,
    model: input.model,
    ...(input.effort ? { effort: input.effort } : {}),
    approvalPolicy: input.policy.approvalPolicy,
    approvalsReviewer: "user" as const,
    sandboxPolicy:
      input.policy.sandboxPolicyType === "readOnly"
        ? { type: "readOnly" as const, networkAccess: false }
        : {
            type: "workspaceWrite" as const,
            writableRoots: [input.cwd],
            networkAccess: false,
          },
  };
}

export function validateTurnStartResponse(result: unknown): { turnId: string; status: string } {
  if (!isPlainObject(result) || !isPlainObject(result.turn)) {
    throw new Error("invalid turn/start response: missing turn object");
  }
  if (typeof result.turn.id !== "string" || result.turn.id.trim().length === 0) {
    throw new Error("invalid turn/start response: missing turn.id");
  }
  return {
    turnId: result.turn.id,
    status: typeof result.turn.status === "string" ? result.turn.status : "inProgress",
  };
}

export function parseServerApprovalRequest(
  method: string,
  params: Record<string, unknown>,
): {
  kind: CodexApprovalKind;
  threadId: string;
  turnId: string;
  itemId: string;
  detail: Record<string, unknown>;
} | null {
  let kind: CodexApprovalKind;
  if (method === "item/commandExecution/requestApproval") {
    kind = "command";
  } else if (method === "item/fileChange/requestApproval") {
    kind = "file";
  } else if (method === "item/permissions/requestApproval") {
    kind = "permissions";
  } else {
    return null;
  }

  const threadId = typeof params.threadId === "string" ? params.threadId : "";
  const turnId = typeof params.turnId === "string" ? params.turnId : "";
  const itemId = typeof params.itemId === "string" ? params.itemId : "";
  if (!threadId || !turnId || !itemId) {
    throw new Error(`approval request '${method}' missing threadId/turnId/itemId`);
  }
  return { kind, threadId, turnId, itemId, detail: params };
}

export function buildApprovalRpcResult(kind: CodexApprovalKind, decision: CodexApprovalDecision): Record<string, unknown> {
  if (kind === "permissions") {
    if (decision === "accept") {
      throw new Error("permissions approval must never be accepted");
    }
    return { permissions: {}, scope: "turn" };
  }
  return { decision };
}

export interface NormalizedFileChangeItem {
  path: string;
  operation: "add" | "modify";
}

function parseSingleOpToken(rawVal: unknown): "add" | "modify" | null {
  if (typeof rawVal !== "string") return null;
  const lowered = rawVal.trim().toLowerCase();
  if (lowered === "add" || lowered === "create") return "add";
  if (lowered === "modify" || lowered === "update") return "modify";
  return null;
}

function normalizeChangeOperation(raw: Record<string, unknown>): "add" | "modify" | null {
  const candidates: Array<"add" | "modify"> = [];
  if (raw.operation !== undefined) {
    const parsed = parseSingleOpToken(raw.operation);
    if (!parsed) return null;
    candidates.push(parsed);
  }
  if (raw.kind !== undefined) {
    const kindToken =
      typeof raw.kind === "string"
        ? raw.kind
        : isPlainObject(raw.kind) && typeof raw.kind.type === "string"
          ? raw.kind.type
          : null;
    const parsed = parseSingleOpToken(kindToken);
    if (!parsed) return null;
    candidates.push(parsed);
  }
  if (raw.type !== undefined) {
    const parsed = parseSingleOpToken(raw.type);
    if (!parsed) return null;
    candidates.push(parsed);
  }
  if (candidates.length === 0) return null;
  const first = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i] !== first) return null;
  }
  return first;
}

function normalizeStructuredChangeList(
  rawList: unknown[],
  label: string,
  normalizedRoot: string,
): { ok: true; items: NormalizedFileChangeItem[] } | { ok: false; reason: string } {
  if (rawList.length === 0) {
    return { ok: false, reason: `${label} must not be empty` };
  }
  const items: NormalizedFileChangeItem[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const entry = rawList[i];
    if (!isPlainObject(entry)) {
      return { ok: false, reason: `${label}[${i}] must be an object` };
    }
    if (typeof entry.path !== "string" || entry.path.trim().length === 0 || entry.path.includes("\0")) {
      return { ok: false, reason: `${label}[${i}].path is missing or invalid` };
    }
    const op = normalizeChangeOperation(entry);
    if (!op) {
      return { ok: false, reason: `${label}[${i}] lacks verifiable consistent add/modify operation` };
    }
    let relPath: string;
    const rawPath = entry.path.trim();
    if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\")) {
      const absTarget = resolve(rawPath);
      if (!pathIsInsideOrEqual(absTarget, normalizedRoot)) {
        return { ok: false, reason: `${label}[${i}].path escapes candidate root` };
      }
      const prefixLen = normalizedRoot.endsWith("\\") || normalizedRoot.endsWith("/")
        ? normalizedRoot.length
        : normalizedRoot.length + 1;
      relPath = absTarget.slice(prefixLen).replace(/\\/g, "/");
    } else {
      relPath = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
    }
    if (
      !relPath ||
      relPath === "." ||
      relPath.endsWith("/") ||
      relPath.includes("*") ||
      relPath.includes("?") ||
      relPath.includes("//") ||
      relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      return { ok: false, reason: `${label}[${i}].path is ambiguous or invalid: ${rawPath}` };
    }
    items.push({ path: relPath, operation: op });
  }
  return { ok: true, items };
}

export function extractStructuredFileChangeItems(
  payload: Record<string, unknown>,
  candidateSourcePath: string,
): { ok: true; items: NormalizedFileChangeItem[] } | { ok: false; reason: string } {
  const hasChanges = payload.changes !== undefined && payload.changes !== null;
  const hasItemChanges = payload.itemChanges !== undefined && payload.itemChanges !== null;
  if (!hasChanges && !hasItemChanges) {
    return { ok: false, reason: "file approval lacks verifiable structured changes" };
  }
  if (hasChanges && !Array.isArray(payload.changes)) {
    return { ok: false, reason: "changes must be an array" };
  }
  if (hasItemChanges && !Array.isArray(payload.itemChanges)) {
    return { ok: false, reason: "itemChanges must be an array" };
  }

  const normalizedRoot = resolve(candidateSourcePath);
  const parsedChanges = hasChanges
    ? normalizeStructuredChangeList(payload.changes as unknown[], "changes", normalizedRoot)
    : null;
  if (parsedChanges && !parsedChanges.ok) return parsedChanges;

  const parsedItemChanges = hasItemChanges
    ? normalizeStructuredChangeList(payload.itemChanges as unknown[], "itemChanges", normalizedRoot)
    : null;
  if (parsedItemChanges && !parsedItemChanges.ok) return parsedItemChanges;

  if (parsedChanges?.ok && parsedItemChanges?.ok) {
    const sigA = parsedChanges.items.map((x) => `${x.operation}:${x.path}`).sort();
    const sigB = parsedItemChanges.items.map((x) => `${x.operation}:${x.path}`).sort();
    if (sigA.length !== sigB.length || sigA.some((v, idx) => v !== sigB[idx])) {
      return { ok: false, reason: "conflicting changes and itemChanges lists" };
    }
    return parsedChanges;
  }
  return parsedChanges ?? parsedItemChanges!;
}

export function mapTurnCompletionStatus(
  params: Record<string, unknown>,
  expectedThreadId: string,
  expectedTurnId: string,
): {
  matched: boolean;
  state: "succeeded" | "failed" | "cancelled" | "interrupted_unknown";
  errorMessage: string | null;
} {
  if (params.threadId !== expectedThreadId || !isPlainObject(params.turn) || params.turn.id !== expectedTurnId) {
    return { matched: false, state: "interrupted_unknown", errorMessage: null };
  }
  const status = params.turn.status;
  const errObj = isPlainObject(params.turn.error) ? params.turn.error : null;
  const errorMessage = errObj && typeof errObj.message === "string" ? errObj.message : null;
  if (status === "completed") {
    return { matched: true, state: "succeeded", errorMessage: null };
  }
  if (status === "failed") {
    return { matched: true, state: "failed", errorMessage: errorMessage ?? "turn failed" };
  }
  if (status === "interrupted") {
    return { matched: true, state: "cancelled", errorMessage: errorMessage ?? "turn interrupted" };
  }
  return {
    matched: true,
    state: "interrupted_unknown",
    errorMessage: errorMessage ?? `unknown turn status: ${String(status)}`,
  };
}

export interface CodexDiscoveredModel {
  id: string;
  efforts: string[];
  defaultEffort: string | null;
  isDefault?: boolean;
  hidden?: boolean;
}

export const DEFAULT_VALID_CODEX_EFFORTS: ReadonlySet<string> = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

export function isValidCodexEffort(effort: string, allowedEfforts?: ReadonlySet<string>): boolean {
  const trimmed = effort.trim();
  if (!trimmed || trimmed === "unknown" || trimmed === "unspecified") {
    return false;
  }
  if (allowedEfforts && allowedEfforts.size > 0) {
    return allowedEfforts.has(trimmed);
  }
  return DEFAULT_VALID_CODEX_EFFORTS.has(trimmed);
}

export function extractTurnActualEfforts(
  payload: unknown,
  allowedEfforts?: ReadonlySet<string>,
): { efforts: string[]; invalid: boolean; conflict: boolean } {
  if (!isPlainObject(payload)) return { efforts: [], invalid: false, conflict: false };
  const turnObj = isPlainObject(payload.turn) ? payload.turn : null;
  const candidates = [
    turnObj?.effort,
    turnObj?.reasoningEffort,
    payload.effort,
    payload.reasoningEffort,
  ];
  const validSet = new Set<string>();
  let invalid = false;
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      const trimmed = c.trim();
      if (isValidCodexEffort(trimmed, allowedEfforts)) {
        validSet.add(trimmed);
      } else {
        invalid = true;
      }
    }
  }
  const efforts = Array.from(validSet);
  return {
    efforts,
    invalid,
    conflict: efforts.length > 1,
  };
}

export function extractTurnActualEffort(
  payload: unknown,
  allowedEfforts?: ReadonlySet<string>,
): string | null {
  const res = extractTurnActualEfforts(payload, allowedEfforts);
  if (res.invalid || res.conflict || res.efforts.length !== 1) {
    return null;
  }
  return res.efforts[0]!;
}

export function extractThreadPathFromThreadReadResponse(
  result: unknown,
  expectedThreadId: string,
): string | null {
  if (!isPlainObject(result) || !isPlainObject(result.thread)) {
    return null;
  }
  const thread = result.thread;
  if (thread.id !== expectedThreadId) {
    return null;
  }
  if (typeof thread.path === "string" && thread.path.trim().length > 0) {
    return thread.path.trim();
  }
  return null;
}

export function isTrustedOfficialThreadRecordPath(threadPath: string, codexHome: string): boolean {
  const trimmedPath = threadPath.trim();
  const trimmedHome = codexHome.trim();
  if (!trimmedPath || !trimmedHome || !isAbsolute(trimmedPath)) {
    return false;
  }
  if (extname(trimmedPath).toLowerCase() !== ".jsonl") {
    return false;
  }
  const normTarget = resolve(trimmedPath);
  const normHome = resolve(trimmedHome);
  if (pathEqualsCaseAware(normTarget, normHome)) {
    return false;
  }
  return pathIsInsideOrEqual(normTarget, normHome);
}

export type CodexRolloutEffortResult =
  | { status: "matched"; effort: string; evidenceType: "session_meta+turn_context" }
  | { status: "missing"; effort: null; reason: string }
  | { status: "conflict"; effort: null; reason: string }
  | { status: "invalid"; effort: null; reason: string };

export function parseCodexRolloutTurnEffort(
  content: string,
  expected: {
    threadId: string;
    turnId: string;
    model?: string;
    cwd?: string;
    allowedEfforts?: ReadonlySet<string>;
  },
): CodexRolloutEffortResult {
  const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) {
    return { status: "missing", effort: null, reason: "empty thread rollout record" };
  }
  const sessionMetaIds = new Set<string>();
  const matchingTurnEfforts = new Set<string>();
  let sawMatchingTurnContext = false;
  let sawMatchingTurnContextWithoutEffort = false;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { status: "invalid", effort: null, reason: "malformed JSON line in thread rollout record" };
    }
    if (!isPlainObject(parsed)) {
      return { status: "invalid", effort: null, reason: "non-object JSON line in thread rollout record" };
    }
    const rowType = parsed.type;
    const payload = isPlainObject(parsed.payload) ? parsed.payload : null;
    if (rowType === "session_meta") {
      const metaId = typeof payload?.id === "string" ? payload.id.trim() : "";
      if (!metaId) {
        return { status: "invalid", effort: null, reason: "session_meta missing payload.id" };
      }
      sessionMetaIds.add(metaId);
      if (typeof payload?.cwd === "string" && payload.cwd.trim().length > 0 && expected.cwd) {
        if (!pathEqualsCaseAware(payload.cwd, expected.cwd)) {
          return { status: "invalid", effort: null, reason: "session_meta.cwd mismatch" };
        }
      }
    } else if (rowType === "turn_context") {
      const turnId = typeof payload?.turn_id === "string" ? payload.turn_id.trim() : "";
      if (!turnId || turnId !== expected.turnId) {
        continue;
      }
      sawMatchingTurnContext = true;
      if (typeof payload?.cwd === "string" && payload.cwd.trim().length > 0 && expected.cwd) {
        if (!pathEqualsCaseAware(payload.cwd, expected.cwd)) {
          return { status: "invalid", effort: null, reason: "turn_context.cwd mismatch" };
        }
      }
      if (typeof payload?.model === "string" && payload.model.trim().length > 0 && expected.model) {
        if (payload.model.trim() !== expected.model) {
          return { status: "invalid", effort: null, reason: "turn_context.model mismatch" };
        }
      }
      const rawEffort = payload?.effort;
      if (typeof rawEffort === "string" && rawEffort.trim().length > 0) {
        const trimmedEffort = rawEffort.trim();
        if (!isValidCodexEffort(trimmedEffort, expected.allowedEfforts)) {
          return { status: "invalid", effort: null, reason: `invalid turn_context.payload.effort '${trimmedEffort}'` };
        }
        matchingTurnEfforts.add(trimmedEffort);
      } else {
        sawMatchingTurnContextWithoutEffort = true;
      }
    }
  }

  if (sessionMetaIds.size !== 1 || !sessionMetaIds.has(expected.threadId)) {
    return {
      status: "invalid",
      effort: null,
      reason:
        sessionMetaIds.size === 0
          ? "missing session_meta.id in thread rollout record"
          : "session_meta.id does not uniquely match bound threadId",
    };
  }
  if (!sawMatchingTurnContext || matchingTurnEfforts.size === 0) {
    return { status: "missing", effort: null, reason: "no matching turn_context.payload.effort for bound turnId" };
  }
  if (matchingTurnEfforts.size > 1 || sawMatchingTurnContextWithoutEffort) {
    return { status: "conflict", effort: null, reason: "conflicting turn_context.payload.effort values for bound turnId" };
  }
  return {
    status: "matched",
    effort: Array.from(matchingTurnEfforts)[0]!,
    evidenceType: "session_meta+turn_context",
  };
}

export function validateModelListResponse(raw: unknown): CodexDiscoveredModel[] {
  if (!isPlainObject(raw)) {
    throw new Error("model/list response must be an object");
  }
  const rawList = Array.isArray(raw.models)
    ? raw.models
    : Array.isArray(raw.data)
      ? raw.data
      : null;
  if (!rawList) {
    throw new Error("model/list response missing models/data array");
  }
  const out: CodexDiscoveredModel[] = [];
  for (const item of rawList) {
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === "string"
      ? item.id.trim()
      : typeof item.model === "string"
        ? item.model.trim()
        : "";
    if (!id) continue;

    let efforts: string[] = [];
    if (Array.isArray(item.efforts)) {
      efforts = item.efforts.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map((e) => e.trim());
    } else if (Array.isArray(item.supportedReasoningEfforts)) {
      efforts = item.supportedReasoningEfforts
        .map((entry) => {
          if (typeof entry === "string") return entry.trim();
          if (isPlainObject(entry) && typeof entry.reasoningEffort === "string") return entry.reasoningEffort.trim();
          return "";
        })
        .filter((e) => e.length > 0);
    }
    const defaultEffortRaw = typeof item.defaultEffort === "string"
      ? item.defaultEffort.trim()
      : typeof item.defaultReasoningEffort === "string"
        ? item.defaultReasoningEffort.trim()
        : "";
    const defaultEffort = defaultEffortRaw && (efforts.length === 0 || efforts.includes(defaultEffortRaw))
      ? defaultEffortRaw
      : (efforts[0] ?? null);
    out.push({ id, efforts, defaultEffort, ...(item.isDefault === true ? { isDefault: true } : {}),
      ...(item.hidden === true ? { hidden: true } : {}) });
  }
  return out;
}
