import { resolve } from "node:path";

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
  sandbox: CodexSandboxMode;
  sandboxPolicyType: "workspaceWrite" | "readOnly";
  writableRoot: string;
  networkAccess: false;
  approvalPolicy: CodexApprovalPolicy;
  approvalsReviewer: "user";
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
): { threadId: string; model: string; cwd: string } {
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
  };
}

export function buildTurnStartParams(input: {
  threadId: string;
  prompt: string;
  cwd: string;
  model: string;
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
