import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { ObservedSummaryFailure } from "../../packages/graph/projection.ts";
import { CollaborationError, type CollaborationOptions } from "../../packages/collaboration/contracts.ts";
import type { DevelopmentLoopController } from "../../packages/collaboration/development-loop.ts";
import type { CollaborationOrchestrator } from "../../packages/collaboration/orchestrator.ts";
import type { AgyBackend, AgyBackendOptions } from "../../packages/execution/agy-backend.ts";
import type { CodexBackend, CodexBackendOptions } from "../../packages/execution/codex-backend.ts";
import type { DshBackend, DshBackendOptions } from "../../packages/execution/dsh-backend.ts";
import type { LocalRunner } from "../../packages/execution/local-runner.ts";
import type { ModelApiBackend, ModelApiBackendOptions } from "../../packages/execution/model-api-backend.ts";
import { QueueError, type QueueErrorCode, type RunQueue } from "../../packages/execution/run-queue.ts";
import type { RunStore } from "../../packages/execution/run-store.ts";
import type { ProjectSupervisor } from "../../packages/execution/supervisor.ts";
import { ResourceError, type ResourceErrorCode } from "../../packages/memory/resource-store.ts";
import { RoundSummaryError, type RoundSummaryErrorCode } from "../../packages/memory/round-summary.ts";
import { SpaceManagerError, type LifecycleProvider, type SpaceManagerErrorCode } from "../../packages/memory/space-manager.ts";
import { WorkspaceBackupError, type WorkspaceBackupErrorCode } from "../../packages/memory/workspace-backup.ts";
import { WorkspaceRestoreError, type WorkspaceRestoreErrorCode } from "../../packages/memory/workspace-restore.ts";
import { WorkspaceError, type WorkspaceErrorCode } from "../../packages/workspace/candidates.ts";
import { ReadOnlyRestoreError, type WorkspaceMode, type WorkspaceStore } from "../../packages/workspace/project-store.ts";
import type { HostLifecycle } from "./lifecycle.ts";
import type { RemoteAccessStore, TailscaleStatus } from "./tailscale.ts";

export interface WorkspaceHost {
  store: WorkspaceStore | null;
  onWatchAttention?: (active: boolean) => void;
  delegations?: import("./delegation-controller.ts").DelegationController;
  autoDiscoverEnabled?: boolean;
  hostLifecycle?: HostLifecycle;
  tailscaleDetector?: () => Promise<TailscaleStatus>;
  remoteAccessStore?: RemoteAccessStore;
  supervisor?: ProjectSupervisor;
  supervisorFetchImpl?: typeof fetch;
  runs?: RunStore;
  runner?: LocalRunner;
  queue?: RunQueue;
  codex?: CodexBackend | null;
  codexConfig?: CodexBackendOptions | null;
  lifecycle?: LifecycleProvider;
  orchestrator?: CollaborationOrchestrator;
  developmentLoop?: DevelopmentLoopController;
  collaborationOptions?: CollaborationOptions;
  dsh?: DshBackend;
  dshConfig?: DshBackendOptions;
  agy?: AgyBackend | null;
  agyConfig?: AgyBackendOptions | null;
  openAiApi?: ModelApiBackend | null;
  openAiApiConfig?: Omit<ModelApiBackendOptions, "backendId"> | null;
  deepSeekApi?: ModelApiBackend | null;
  deepSeekApiConfig?: Omit<ModelApiBackendOptions, "backendId"> | null;
}

export interface ServerOptions {
  token: string;
  origin?: string;
  staticDir?: string;
  extraAllowedOrigins?: ReadonlySet<string>;
}

export interface WorkspaceBinding {
  epoch: number;
  instanceId: string;
  projectId: string;
  root: string;
  workspaceMode: WorkspaceMode;
}

export interface HostRuntimeState {
  epoch: number;
  instanceId: string;
  boundStore: WorkspaceStore | null;
  busyOperation: string | null;
  summaryVerificationFailures: Map<string, ObservedSummaryFailure>;
}

export type AnyDomainErrorCode =
  | WorkspaceErrorCode
  | ResourceErrorCode
  | RoundSummaryErrorCode
  | SpaceManagerErrorCode
  | WorkspaceBackupErrorCode
  | WorkspaceRestoreErrorCode
  | QueueErrorCode
  | "READ_ONLY_RESTORE";

export const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
};

export function parseWorkspaceViewer(host: WorkspaceHost, url: URL): string | undefined {
  const roles = [...url.searchParams.getAll("roleId"),
    ...url.searchParams.getAll("viewerRoleId").map(id => id === "owner" ? undefined : id)];
  const roleId = roles[0];
  if (roles.some(id => id !== roleId) || (roleId !== undefined && (!roleId.trim() || !host.store?.hasRole(roleId)))) {
    throw new CollaborationError("forbidden", "unknown or conflicting viewer");
  }
  return roleId;
}

export function bindingsEqual(expected: WorkspaceBinding | null, provided: unknown): boolean {
  if (!expected || !provided || typeof provided !== "object" || Array.isArray(provided)) {
    return false;
  }
  const b = provided as Record<string, unknown>;
  return (
    b.epoch === expected.epoch &&
    b.instanceId === expected.instanceId &&
    b.projectId === expected.projectId &&
    b.root === expected.root &&
    b.workspaceMode === expected.workspaceMode
  );
}

export function buildCapabilities(store: WorkspaceStore) {
  const isRestored = store.workspaceMode === "restored-read-only";
  return {
    workspaceMode: store.workspaceMode,
    isRestoredReadOnly: isRestored,
    canSendMessage: !isRestored,
    canEditRoles: !isRestored,
    canEditTasks: !isRestored,
    canCreateCandidate: !isRestored,
    canAcquireLease: !isRestored,
    canReleaseLease: !isRestored,
    canRunDiagnostics: !isRestored,
    canCreateBackup: !isRestored,
    canVerifyBackup: true,
    canRecoverBackup: !isRestored,
    canCreateRestore: !isRestored,
    canRecoverRestore: !isRestored,
    canPreviewStorage: true,
    canManageSpace: !isRestored,
  };
}

export function isNewCodexRoute(pathname: string): boolean {
  return (
    pathname === "/api/providers/codex" ||
    pathname === "/api/providers/codex/check" ||
    pathname === "/api/agent-requests" ||
    pathname === "/api/agent-sessions" ||
    pathname.startsWith("/api/agent-sessions/") ||
    pathname === "/api/agent-approvals" ||
    pathname.startsWith("/api/agent-approvals/")
  );
}

export function isBackupOrRestoreRoute(pathname: string): boolean {
  return (
    pathname === "/api/backups/create" ||
    pathname === "/api/backups/verify" ||
    pathname === "/api/backups/recover" ||
    pathname === "/api/restores/create" ||
    pathname === "/api/restores/recover" ||
    pathname === "/api/storage/manage" ||
    pathname === "/api/storage/release" ||
    pathname === "/api/storage/plan" ||
    pathname === "/api/storage/execute" ||
    pathname === "/api/storage/recover" ||
    pathname.startsWith("/api/storage/operations/")
  );
}

export function assertExactRequestFields(
  data: Record<string, unknown>,
  required: readonly string[],
  label: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const allowed = new Set(["workspaceBinding", ...required]);
  for (const key of Object.keys(data)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} contains unexpected field '${key}'`);
    }
  }
  for (const key of required) {
    if (!(key in data)) {
      throw new Error(`${label} is missing required field '${key}'`);
    }
    out[key] = data[key];
  }
  return out;
}

export function statusForCode(code: AnyDomainErrorCode): number {
  if (code === "INVALID_INPUT" || code === "PATH_UNSAFE" || code === "UNSUPPORTED_BACKEND") return 400;
  if (code === "READ_ONLY_RESTORE") return 403;
  if (code === "NOT_FOUND") return 404;
  return 409;
}

export function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  response.end(payload);
}

export function sendError(
  response: ServerResponse,
  status: number,
  error: string,
  code?: string,
): void {
  json(response, status, code ? { error, code } : { error });
}

export function parseJsonBody(raw: string): Record<string, unknown> {
  const value = JSON.parse(raw || "{}") as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("body must be an object");
  }
  return value as Record<string, unknown>;
}

export function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4_000_000) {
        reject(new Error("request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolveBody(parseJsonBody(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

export function authorized(
  request: IncomingMessage,
  optionsOrToken: ServerOptions | string,
  isExtraTokenValid?: (candidate: string) => boolean,
): boolean {
  const headerToken = request.headers["x-pa-token"];
  if (typeof headerToken !== "string" || headerToken.length === 0) {
    return false;
  }
  const expectedToken =
    typeof optionsOrToken === "string" ? optionsOrToken : optionsOrToken.token;
  if (headerToken === expectedToken) {
    return true;
  }
  return Boolean(isExtraTokenValid?.(headerToken));
}

export function parseTrustedOriginsEnv(raw = process.env.PA_TRUSTED_ORIGINS): string[] {
  if (!raw || typeof raw !== "string") return [];
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.push(parsed.origin);
      }
    } catch {
      /* ignore invalid origins */
    }
  }
  return origins;
}

function collectAllowedHosts(
  localPort: number | undefined,
  options: ServerOptions,
  extraAllowedOrigins?: ReadonlySet<string>,
): Set<string> {
  const hosts = new Set<string>();
  if (localPort) {
    hosts.add(`127.0.0.1:${localPort}`);
  }
  const addHosts = (origins?: ReadonlySet<string>) => {
    if (!origins) return;
    for (const entry of origins) {
      try {
        const parsed = new URL(entry);
        if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host) {
          hosts.add(parsed.host);
        }
      } catch {
        /* ignore invalid origin */
      }
    }
  };
  addHosts(options.extraAllowedOrigins);
  addHosts(extraAllowedOrigins);
  return hosts;
}

export function sameOrigin(
  request: IncomingMessage,
  options: ServerOptions,
  extraAllowedOrigins?: ReadonlySet<string>,
): boolean {
  const port = request.socket?.localPort;
  const expected = options.origin ?? (port ? `http://127.0.0.1:${port}` : "");
  const reqOrigin = request.headers.origin;
  if (!reqOrigin) return false;
  const isPrimary = Boolean(expected && reqOrigin === expected);
  const isExtra =
    Boolean(extraAllowedOrigins?.has(reqOrigin)) ||
    Boolean(options.extraAllowedOrigins?.has(reqOrigin));
  if (!isPrimary && !isExtra) return false;
  if (!options.origin && request.headers.host) {
    if (isPrimary && port && request.headers.host === `127.0.0.1:${port}`) {
      return true;
    }
    const allowedHosts = collectAllowedHosts(port, options, extraAllowedOrigins);
    if (!allowedHosts.has(request.headers.host)) {
      return false;
    }
  }
  return true;
}

export function checkOriginAndHost(
  request: IncomingMessage,
  options: ServerOptions,
  response: ServerResponse,
  extraAllowedOrigins?: ReadonlySet<string>,
): boolean {
  if (request.headers.origin !== undefined && !sameOrigin(request, options, extraAllowedOrigins)) {
    sendError(response, 403, "origin rejected", "FORBIDDEN");
    return false;
  }
  const localPort = request.socket?.localPort;
  if (!options.origin && localPort && request.headers.host) {
    const allowedHosts = collectAllowedHosts(localPort, options, extraAllowedOrigins);
    if (!allowedHosts.has(request.headers.host)) {
      sendError(response, 403, "host rejected", "FORBIDDEN");
      return false;
    }
  }
  return true;
}

export function serveStatic(filePath: string, response: ServerResponse): boolean {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
  const type = STATIC_MIME_TYPES[extname(filePath)] ?? "application/octet-stream";
  const raw = readFileSync(filePath);
  response.writeHead(200, { "content-type": `${type}; charset=utf-8`, "content-length": raw.length });
  response.end(raw);
  return true;
}

export function attachmentBytes(value: unknown): Array<{ name: string; mime: string; bytes: Uint8Array }> {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (!item || typeof item !== "object") throw new Error("invalid attachment");
    const record = item as Record<string, unknown>;
    if (
      typeof record.name !== "string" ||
      typeof record.mime !== "string" ||
      typeof record.data !== "string"
    ) {
      throw new Error("invalid attachment fields");
    }
    return { name: record.name, mime: record.mime, data: record.data };
  }).map((item) => {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(item.data)) throw new Error("invalid attachment encoding");
    return { name: item.name, mime: item.mime, bytes: new Uint8Array(Buffer.from(item.data, "base64")) };
  });
}

export function decodePathParam(raw: string, label: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded) throw new QueueError("INVALID_INPUT", `${label} is required`);
    return decoded;
  } catch (error) {
    if (error instanceof QueueError) throw error;
    throw new QueueError("INVALID_INPUT", `malformed ${label}`);
  }
}

export function parseRunRequest(data: Record<string, unknown>): {
  taskId: string;
  roundId: string;
  backend: string;
  requestId: string;
  acknowledgeUnknownRunId?: string;
} {
  const allowed = new Set(["taskId", "roundId", "backend", "requestId", "acknowledgeUnknownRunId"]);
  for (const key of Object.keys(data)) {
    if (!allowed.has(key)) throw new Error(`unexpected run field: ${key}`);
  }
  for (const key of ["taskId", "roundId", "backend", "requestId"] as const) {
    if (typeof data[key] !== "string" || !(data[key] as string)) {
      throw new Error(`${key} must be a non-empty string`);
    }
  }
  if (
    data.acknowledgeUnknownRunId !== undefined &&
    (typeof data.acknowledgeUnknownRunId !== "string" || !data.acknowledgeUnknownRunId)
  ) {
    throw new Error("acknowledgeUnknownRunId must be a non-empty string");
  }
  return {
    taskId: data.taskId as string,
    roundId: data.roundId as string,
    backend: data.backend as string,
    requestId: data.requestId as string,
    acknowledgeUnknownRunId: data.acknowledgeUnknownRunId as string | undefined,
  };
}

export function sendDomainError(response: ServerResponse, error: unknown): void {
  if (error instanceof CollaborationError) {
    sendError(response, error.status, error.message, error.code);
    return;
  }
  if (
    error instanceof WorkspaceError ||
    error instanceof ResourceError ||
    error instanceof RoundSummaryError ||
    error instanceof SpaceManagerError ||
    error instanceof WorkspaceBackupError ||
    error instanceof WorkspaceRestoreError ||
    error instanceof QueueError ||
    error instanceof ReadOnlyRestoreError
  ) {
    sendError(response, statusForCode(error.code), error.message, error.code);
    return;
  }
  sendError(
    response,
    400,
    error instanceof Error ? error.message : "request failed",
    "INVALID_INPUT",
  );
}
