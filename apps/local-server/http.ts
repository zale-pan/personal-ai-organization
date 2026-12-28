import { getApplyHistory, rollbackAppliedChanges } from "../../packages/workspace/apply-history.ts";
import { canReceiveChat, chatHistory, conversationTaskLinks, workTaskForMessage } from "../../packages/graph/conversation-links.ts";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { summarizeWork } from "../../packages/graph/work-summary.ts";
import { reviewSuccessors } from "../../packages/memory/review-links.ts";
import {
  buildProjection,
  chatTaskHeading,
  isRoundVisibleToViewer,
  readSummaryLocatorMetadata,
  type ObservedSummaryFailure,
} from "../../packages/graph/projection.ts";
import { CollaborationStore, validateAllowedJsonBody } from "../../packages/collaboration/collaboration-store.ts";
import { CollaborationError } from "../../packages/collaboration/contracts.ts";
import { checkFeedbackSource } from "../../packages/collaboration/review-workflow.ts";
import { codexSelectionIssue, unsupportedReason } from "../../packages/execution/execution-preview.ts";
import { discussionGroupIssue } from "../../packages/contracts/review.ts";
import { requireReviewOwner, reviewGet, reviewPost } from "./routes/reviews.ts";
import { messageLimit, readProjectMessages, readTimeline } from "./routes/timeline.ts";
import { delegationRoute } from "./routes/delegations.ts";
import {
  applyDirectBuild,
  discardDirectBuild,
  directHistoryBudget,
  effectiveRoleBackend,
  isDirectBuildCandidate,
  listDirectBuilds,
  recoverInterruptedDirectBuilds,
  selectDirectBuildRole,
  startDirectBuild,
} from "../../packages/collaboration/direct-build.ts";
import { DevelopmentLoopController } from "../../packages/collaboration/development-loop.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { CollaborationOrchestrator } from "../../packages/collaboration/orchestrator.ts";
import {
  ensureProjectDiscussionScope,
  getActiveProjectDiscussionScope,
  getMemberRuntimeSnapshot,
  onMemberConfigOrRoleChanged,
  prepareProjectMembers,
  rebuildMemberSession,
  type BackendProbeResult,
} from "../../packages/collaboration/member-sessions.ts";
import { AGY_BACKEND_ID } from "../../packages/execution/agy-backend.ts";
import { createDshQueueBackend, DSH_BACKEND_ID } from "../../packages/execution/dsh-backend.ts";
import {
  MODEL_API_BACKEND_VERSION,
  resolveModelApiKey,
} from "../../packages/execution/model-api-backend.ts";
import {
  computeMemberConfigFingerprint,
  DEEPSEEK_API_BACKEND_ID,
  isRoleBackendConfigValid,
  OPENAI_API_BACKEND_ID,
  validateRoleBackendConfig,
} from "../../packages/execution/role-backends.ts";
import {
  buildOrReuseContextSnapshot,
  contextMessageBody,
  confirmKnowledge,
  createKnowledge,
  getContextDelivery,
  invalidateKnowledge,
  listContextDeliveries,
  listKnowledge,
  normalizeContextCursorQuery,
} from "../../packages/memory/context.ts";
import { postMessage } from "../../packages/memory/messages.ts";
import { recentChatText } from "../../packages/memory/chat-history.ts";
import { readAllStoredResources } from "../../packages/memory/resource-store.ts";
import { SpaceManager, type LifecycleProvider } from "../../packages/memory/space-manager.ts";
import { DEFAULT_CONVERSATION_ID, WorkspaceStore } from "../../packages/workspace/project-store.ts";
import {
  createCandidate,
  getCandidate,
  WorkspaceError,
  type CandidateRequest,
} from "../../packages/workspace/candidates.ts";
import { buildCandidateDiffPreview } from "../../packages/workspace/candidate-diff.ts";
import {
  acquireWriteLease,
  readWriteLease,
  releaseWriteLease,
  type AcquireLeaseRequest,
  type ReleaseLeaseRequest,
} from "../../packages/workspace/write-lease.ts";
import { RunStore } from "../../packages/execution/run-store.ts";
import { LocalRunner } from "../../packages/execution/local-runner.ts";
import { QueueError, RunQueue, createLocalDiagnosticBackend } from "../../packages/execution/run-queue.ts";
import { CODEX_BACKEND_ID } from "../../packages/execution/codex-protocol.ts";
import { MAX_AGENT_PROMPT_UTF8_BYTES, ProviderStore } from "../../packages/execution/provider-store.ts";
import { SseHub, type SseStateSnapshot } from "./sse.ts";
import {
  assertExactRequestFields,
  attachmentBytes,
  authorized,
  bindingsEqual,
  buildCapabilities,
  checkOriginAndHost,
  decodePathParam,
  isBackupOrRestoreRoute,
  isNewCodexRoute,
  json,
  parseRunRequest,
  parseTrustedOriginsEnv,
  parseWorkspaceViewer,
  readJson,
  sameOrigin,
  sendDomainError,
  serveStatic,
  type HostRuntimeState,
  type ServerOptions,
  type WorkspaceBinding,
  type WorkspaceHost,
} from "./http-utils.ts";
import {
  detectTailscaleStatus,
  isTailscaleIpv4,
  OneTimePairingStore,
  RemoteAccessStore,
  type TailscaleStatus,
} from "./tailscale.ts";
import { handleStorageGet, handleStoragePost } from "./routes/storage.ts";
import { handleSupervisorGet, handleSupervisorPost } from "./routes/supervisor.ts";
import {
  handleConversationMutation,
  handleConversationsGet,
  handleConversationsPost,
} from "./routes/conversations.ts";
import {
  deriveAgyStatus,
  deriveCodexStatus,
  ensureAgy,
  ensureAgyCapabilitiesDiscovered,
  ensureBackendsReadyForIds,
  ensureCodex,
  ensureCodexCapabilitiesDiscovered,
  ensureDeepSeekApi,
  ensureDsh,
  ensureOpenAiApi,
  handleAgyPost,
  handleBackendsDelete,
  handleBackendsGet,
  handleCodexPost,
  handleUnboundBackendsPost,
  hostCapabilities,
  isCheckingCodex,
  syncHostBackendsToRuntime,
} from "./routes/backends.ts";

export type { ServerOptions, WorkspaceHost } from "./http-utils.ts";

const hostRuntimeMap = new WeakMap<WorkspaceHost, HostRuntimeState>();

function getHostRuntime(host: WorkspaceHost): HostRuntimeState {
  let state = hostRuntimeMap.get(host);
  if (!state) {
    state = {
      epoch: 1,
      instanceId: randomUUID(),
      boundStore: host.store,
      busyOperation: null,
      summaryVerificationFailures: new Map(),
    };
    hostRuntimeMap.set(host, state);
    if (host.store) {
      configureHostBackends(host);
    }
  } else if (state.boundStore !== host.store) {
    state.epoch += 1;
    state.instanceId = randomUUID();
    state.boundStore = host.store;
    state.summaryVerificationFailures.clear();
    if (host.store) {
      configureHostBackends(host);
    }
  }
  return state;
}

function resolveLifecycleProvider(host: WorkspaceHost): LifecycleProvider {
  if (host.lifecycle) return host.lifecycle;
  return ensureDevelopmentLoop(host).createLifecycleProvider();
}

function getWorkspaceBinding(host: WorkspaceHost): WorkspaceBinding | null {
  const runtime = getHostRuntime(host);
  if (!host.store) return null;
  return {
    epoch: runtime.epoch,
    instanceId: runtime.instanceId,
    projectId: host.store.projectId,
    root: host.store.root,
    workspaceMode: host.store.workspaceMode,
  };
}

export function configureHostBackends(host: WorkspaceHost): void {
  if (!host.store) return;
  if (host.orchestrator?.store !== host.store) {
    new CollaborationStore(host.store).reconcileOnOpen();
    recoverInterruptedDirectBuilds(host.store);
  }
  try {
    ensureRuns(host);
    ensureQueue(host);
    ensureOrchestrator(host);
    ensureDevelopmentLoop(host);
  } catch {
    /* defer provider config errors to request handlers */
  }
}

function ensureRuns(host: WorkspaceHost): { runs: RunStore; runner?: LocalRunner } {
  if (!host.store) throw new Error("bind a workspace first");
  if (!host.runs || host.runs.workspace !== host.store) {
    host.runs = new RunStore(host.store);
    host.runner =
      host.store.workspaceMode === "restored-read-only"
        ? undefined
        : new LocalRunner(host.store, host.runs);
  }
  return { runs: host.runs, runner: host.runner };
}

function ensureQueue(host: WorkspaceHost): RunQueue {
  if (!host.store) throw new Error("bind a workspace first");
  const codex = ensureCodex(host);
  const dsh = ensureDsh(host);
  const agy = ensureAgy(host);
  const openAiApi = ensureOpenAiApi(host);
  const deepSeekApi = ensureDeepSeekApi(host);
  const dshQueueBackend = createDshQueueBackend(host.store, dsh);
  if (!host.queue || host.queue.workspace !== host.store) {
    const backends = [
      createLocalDiagnosticBackend(host.store.root),
      dshQueueBackend,
      ...(codex ? [codex] : []),
      agy,
      ...(openAiApi ? [openAiApi] : []),
      ...(deepSeekApi ? [deepSeekApi] : []),
    ];
    host.queue = new RunQueue(host.store, { backends });
  }
  return host.queue;
}

function ensureOrchestrator(host: WorkspaceHost): CollaborationOrchestrator {
  if (!host.store) throw new Error("bind a workspace first");
  if (!host.orchestrator || host.orchestrator.store !== host.store) {
    if (host.orchestrator && host.orchestrator.store !== host.store) {
      void host.orchestrator.close().catch(() => undefined);
    }
    const queue = ensureQueue(host);
    const codex = ensureCodex(host);
    const dsh = ensureDsh(host);
    const agy = ensureAgy(host);
    host.orchestrator = new CollaborationOrchestrator(
      host.store,
      new CollaborationStore(host.store),
      queue,
      new ProviderStore(host.store),
      codex,
      host.collaborationOptions,
      dsh,
      agy,
    );
  } else {
    syncHostBackendsToRuntime(host);
  }
  return host.orchestrator;
}

function ensureDevelopmentLoop(host: WorkspaceHost): DevelopmentLoopController {
  if (!host.store) throw new Error("bind a workspace first");
  if (!host.developmentLoop || host.developmentLoop.store !== host.store) {
    if (host.developmentLoop && host.developmentLoop.store !== host.store) {
      void host.developmentLoop.close().catch(() => undefined);
    }
    const queue = ensureQueue(host);
    const codex = ensureCodex(host);
    const dsh = ensureDsh(host);
    const agy = ensureAgy(host);
    const openAiApi = ensureOpenAiApi(host);
    const deepSeekApi = ensureDeepSeekApi(host);
    host.developmentLoop = new DevelopmentLoopController(
      host.store,
      new CollaborationStore(host.store),
      queue,
      new ProviderStore(host.store),
      codex,
      host.collaborationOptions,
      dsh,
      agy,
      openAiApi,
      deepSeekApi,
    );
  } else {
    syncHostBackendsToRuntime(host);
  }
  return host.developmentLoop;
}

function parseOptionalViewerRoleId(host: WorkspaceHost, url: URL): string | undefined {
  const roleId = url.searchParams.get("roleId");
  if (roleId === null) return undefined;
  if (!roleId.trim() || !host.store?.hasRole(roleId)) {
    throw new CollaborationError("forbidden", "unknown role");
  }
  return roleId;
}

function parseJsonStringArrayQuery(raw: string | null, field: string): string[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CollaborationError("invalid_input", `${field} query parameter must be valid JSON array`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new CollaborationError("invalid_input", `${field} must be a JSON array of non-empty strings`);
  }
  return parsed.map((item) => String(item).trim());
}

async function handleCollaborationGet(
  host: WorkspaceHost,
  url: URL,
  response: ServerResponse,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/collaboration")) return false;
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }
  const collabStore = new CollaborationStore(host.store);

  if (url.pathname === "/api/collaboration/config") {
    json(response, 200, collabStore.getConfig());
    return true;
  }
  if (url.pathname === "/api/collaboration/members/runtime") {
    const bindingParam = url.searchParams.get("workspaceBinding");
    if (bindingParam !== null) {
      let parsedBinding: unknown;
      try {
        parsedBinding = JSON.parse(bindingParam);
      } catch {
        throw new CollaborationError("invalid_input", "workspaceBinding query parameter must be valid JSON");
      }
      if (!bindingsEqual(getWorkspaceBinding(host), parsedBinding)) {
        json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
        return true;
      }
    }
    json(response, 200, getMemberRuntimeSnapshot(host.store));
    return true;
  }
  if (url.pathname === "/api/collaboration/discussions") {
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    json(response, 200, collabStore.listDiscussions(viewerRoleId));
    return true;
  }
  const discMatch = url.pathname.match(/^\/api\/collaboration\/discussions\/([^/]+)$/);
  if (discMatch) {
    const id = decodePathParam(discMatch[1], "discussionId");
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    json(response, 200, collabStore.getDiscussion(id, viewerRoleId));
    return true;
  }
  if (url.pathname === "/api/collaboration/plans") {
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    json(response, 200, collabStore.listPlans(viewerRoleId));
    return true;
  }
  const handoffMatch = url.pathname.match(/^\/api\/collaboration\/plans\/([^/]+)\/handoff$/);
  if (handoffMatch) {
    const planId = decodePathParam(handoffMatch[1], "planId");
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    const versionParam = url.searchParams.get("version");
    const version = versionParam !== null ? Number(versionParam) : undefined;
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new CollaborationError("invalid_input", "version query parameter must be a positive integer");
    }
    json(response, 200, collabStore.getPlanHandoff(planId, version, viewerRoleId));
    return true;
  }
  const planMatch = url.pathname.match(/^\/api\/collaboration\/plans\/([^/]+)$/);
  if (planMatch) {
    const planId = decodePathParam(planMatch[1], "planId");
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    const versionParam = url.searchParams.get("version");
    const version = versionParam !== null ? Number(versionParam) : undefined;
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new CollaborationError("invalid_input", "version query parameter must be a positive integer");
    }
    json(response, 200, collabStore.getPlan(planId, version, viewerRoleId));
    return true;
  }
  if (url.pathname === "/api/collaboration/context") {
    const roleId = url.searchParams.get("roleId") ?? "";
    const taskId = url.searchParams.get("taskId") ?? "";
    const roundId = url.searchParams.get("roundId") ?? "";
    const sourceIds = parseJsonStringArrayQuery(url.searchParams.get("sourceIds"), "sourceIds");
    const cursor = normalizeContextCursorQuery(url.searchParams.get("cursor"));
    const maxBytesRaw = url.searchParams.get("maxBytes");
    const maxBytes = maxBytesRaw !== null ? Number(maxBytesRaw) : undefined;
    if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 256)) {
      throw new CollaborationError("invalid_input", "maxBytes must be an integer >= 256");
    }
    const snapshot = buildOrReuseContextSnapshot(host.store, {
      roleId,
      taskId,
      roundId,
      sourceIds,
      cursor,
      maxBytes,
    });
    json(response, 200, snapshot);
    return true;
  }
  if (url.pathname === "/api/collaboration/context-deliveries") {
    const bindingParam = url.searchParams.get("workspaceBinding");
    if (bindingParam !== null && bindingParam.trim().length > 0) {
      let parsedBinding: unknown;
      try {
        parsedBinding = JSON.parse(bindingParam);
      } catch {
        throw new CollaborationError("invalid_input", "workspaceBinding query parameter must be valid JSON");
      }
      if (!bindingsEqual(getWorkspaceBinding(host), parsedBinding)) {
        json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
        return true;
      }
    }
    const roleIdRaw = url.searchParams.get("roleId");
    const roleId = roleIdRaw !== null && roleIdRaw.trim().length > 0 ? roleIdRaw.trim() : undefined;
    const taskIdRaw = url.searchParams.get("taskId");
    const taskId = taskIdRaw !== null && taskIdRaw.trim().length > 0 ? taskIdRaw.trim() : undefined;
    const roundIdRaw = url.searchParams.get("roundId");
    const roundId = roundIdRaw !== null && roundIdRaw.trim().length > 0 ? roundIdRaw.trim() : undefined;
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw !== null && limitRaw.trim().length > 0 ? Number(limitRaw) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new CollaborationError("invalid_input", "limit must be an integer between 1 and 50");
    }
    const result = listContextDeliveries(host.store, { roleId, taskId, roundId, limit });
    json(response, 200, {
      available: result.available,
      items: result.items,
      workspaceBinding: getWorkspaceBinding(host),
    });
    return true;
  }
  const deliveryMatch = url.pathname.match(/^\/api\/collaboration\/context-deliveries\/([^/]+)$/);
  if (deliveryMatch) {
    const bindingParam = url.searchParams.get("workspaceBinding");
    if (bindingParam !== null && bindingParam.trim().length > 0) {
      let parsedBinding: unknown;
      try {
        parsedBinding = JSON.parse(bindingParam);
      } catch {
        throw new CollaborationError("invalid_input", "workspaceBinding query parameter must be valid JSON");
      }
      if (!bindingsEqual(getWorkspaceBinding(host), parsedBinding)) {
        json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
        return true;
      }
    }
    const deliveryId = decodePathParam(deliveryMatch[1], "deliveryId");
    const roleIdRaw = url.searchParams.get("roleId") ?? url.searchParams.get("viewerRoleId");
    const viewerRoleId = roleIdRaw !== null && roleIdRaw.trim().length > 0 ? roleIdRaw.trim() : undefined;
    json(response, 200, getContextDelivery(host.store, deliveryId, viewerRoleId));
    return true;
  }
  if (url.pathname === "/api/collaboration/knowledge") {
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    json(response, 200, listKnowledge(host.store, viewerRoleId));
    return true;
  }
  return false;
}

// A new round must not make a restricted task (or the chat bound to it)
// accessible via a broader plan. A brand new task has no inherited scope.
function planTaskAccess(store: WorkspaceStore, body: Record<string, unknown>) {
  const { taskId, sourceMessageId, visibility } = body;
  if (typeof taskId !== "string" || !taskId.trim()) throw new CollaborationError("invalid_input", "请选择归属任务。");
  if (visibility !== undefined && (!Array.isArray(visibility) || visibility.some(id => typeof id !== "string"))) {
    throw new CollaborationError("invalid_input", "请检查方案的可见范围。");
  }
  const source = typeof sourceMessageId === "string" && sourceMessageId ? sourceMessageId : undefined;
  const scopedSource = source && workTaskForMessage(store, source);
  const direct = store.hasTable("direct_builds") && store.db.prepare(
    "SELECT round_id FROM direct_builds WHERE project_id=? AND task_id=?",
  ).get(store.projectId, taskId);
  const links = conversationTaskLinks(store).filter(link => link.taskId === taskId);
  if (!links.length && !direct && !scopedSource) return "";
  const members = store.listRoles().filter(role => !visibility?.length || visibility.includes(role.id));
  const inaccessible = members.filter(role => {
    if (direct && !isRoundVisibleToViewer(store, String(direct.round_id), role.id)) return true;
    if (scopedSource && source && !canReceiveChat(store, source, role.id)) return true;
    return links.length && !conversationTaskLinks(store, role.id).some(link => link.taskId === taskId);
  });
  if (!inaccessible.length) return "";
  return inaccessible.map(role => role.name).join("、") +
    (scopedSource ? " 无法查看原消息关联的任务。请从公开对话中的消息整理方案。" :
      " 无法查看所选任务。请选择其他任务或新建任务。");
}

async function handleCollaborationPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (!pathname.startsWith("/api/collaboration")) return false;
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }

  const bindingRequired =
    pathname === "/api/collaboration/config" ||
    pathname === "/api/collaboration/discussions" ||
    pathname === "/api/collaboration/plan-access" ||
    pathname === "/api/collaboration/plans" ||
    pathname.endsWith("/versions") ||
    pathname.endsWith("/review") ||
    pathname.endsWith("/decision");
  if ("workspaceBinding" in data || bindingRequired) {
    const expectedBinding = getWorkspaceBinding(host);
    if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
      json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
      return true;
    }
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  const collabStore = new CollaborationStore(host.store);

  if (pathname === "/api/collaboration/config") {
    const body = validateAllowedJsonBody(
      data,
      [
        "workspaceBinding",
        "expectedRevision",
        "requestId",
        "implementationRoleId",
        "reviewRoleId",
        "discussionRoleId",
        "backendConfigVersion",
      ],
      "collaboration config",
    );
    const saved = collabStore.setConfig({
      expectedRevision: body.expectedRevision as number,
      requestId: body.requestId as string,
      implementationRoleId: body.implementationRoleId as string | null,
      reviewRoleId: body.reviewRoleId as string | null,
      discussionRoleId: body.discussionRoleId as string | null | undefined,
      backendConfigVersion: body.backendConfigVersion as string | undefined,
    });
    json(response, 200, saved);
    return true;
  }

  if (pathname === "/api/collaboration/members/prepare") {
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision"],
      "prepare project members",
    );
    const probeBackend = async (backend: string): Promise<BackendProbeResult> => {
      if (backend === CODEX_BACKEND_ID) {
        await ensureCodexCapabilitiesDiscovered(host);
        const st = deriveCodexStatus(host);
        return st.executableConfigured
          ? { available: true }
          : { available: false, reason: "codex-app-server executable is not configured" };
      }
      if (backend === DSH_BACKEND_ID) {
        await ensureDsh(host).check();
        const st = ensureDsh(host).getStatus();
        return st.available
          ? { available: true }
          : { available: false, reason: st.reason ?? "deepseek-harness is unavailable" };
      }
      if (backend === AGY_BACKEND_ID) {
        await ensureAgyCapabilitiesDiscovered(host);
        const st = deriveAgyStatus(host);
        return st.available
          ? { available: true }
          : { available: false, reason: st.reason ?? "agy is unavailable" };
      }
      if (backend === OPENAI_API_BACKEND_ID || backend === DEEPSEEK_API_BACKEND_ID) {
        const cfg = backend === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
        return resolveModelApiKey(backend, cfg ?? undefined)
          ? { available: true }
          : { available: false, reason: `missing API key credential for ${backend}` };
      }
      return { available: false, reason: `unsupported backend '${backend}'` };
    };
    const snapshot = await prepareProjectMembers(host.store, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      capabilities: () => hostCapabilities(host),
      probeBackend,
    });
    json(response, 200, snapshot);
    return true;
  }

  const memberRebuildMatch = pathname.match(/^\/api\/collaboration\/members\/([^/]+)\/rebuild$/);
  if (memberRebuildMatch) {
    const targetRoleId = decodePathParam(memberRebuildMatch[1], "roleId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedGeneration", "expectedConfigVersion"],
      "rebuild member session",
    );
    const probeBackend = async (backend: string): Promise<BackendProbeResult> => {
      if (backend === CODEX_BACKEND_ID) {
        await ensureCodexCapabilitiesDiscovered(host);
        const st = deriveCodexStatus(host);
        return st.executableConfigured
          ? { available: true }
          : { available: false, reason: "codex-app-server executable is not configured" };
      }
      if (backend === DSH_BACKEND_ID) {
        await ensureDsh(host).check();
        const st = ensureDsh(host).getStatus();
        return st.available
          ? { available: true }
          : { available: false, reason: st.reason ?? "deepseek-harness is unavailable" };
      }
      if (backend === AGY_BACKEND_ID) {
        await ensureAgyCapabilitiesDiscovered(host);
        const st = deriveAgyStatus(host);
        return st.available
          ? { available: true }
          : { available: false, reason: st.reason ?? "agy is unavailable" };
      }
      if (backend === OPENAI_API_BACKEND_ID || backend === DEEPSEEK_API_BACKEND_ID) {
        const cfg = backend === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
        return resolveModelApiKey(backend, cfg ?? undefined)
          ? { available: true }
          : { available: false, reason: `missing API key credential for ${backend}` };
      }
      return { available: false, reason: `unsupported backend '${backend}'` };
    };
    const result = await rebuildMemberSession(host.store, {
      roleId: targetRoleId,
      requestId: body.requestId as string,
      expectedGeneration: body.expectedGeneration as number,
      expectedConfigVersion: body.expectedConfigVersion as number,
      capabilities: () => hostCapabilities(host),
      probeBackend,
    });
    json(response, 200, result);
    return true;
  }

  if (pathname === "/api/collaboration/discussions") {
    const body = validateAllowedJsonBody(
      data,
      [
        "workspaceBinding",
        "requestId",
        "messageId",
        "taskId",
        "roundId",
        "candidateId",
        "participantRoleIds",
        "visibility",
        "maxTurns",
        "timeoutMs",
        "totalTimeMs",
      ],
      "create discussion",
    );
    const created = await collabStore.createDiscussion({
      requestId: body.requestId as string,
      messageId: body.messageId as string,
      taskId: body.taskId as string,
      roundId: body.roundId as string,
      candidateId: body.candidateId as string,
      participantRoleIds: body.participantRoleIds as string[],
      visibility: body.visibility as string[] | undefined,
      maxTurns: body.maxTurns as number | undefined,
      timeoutMs: body.timeoutMs as number | undefined,
      totalTimeMs: body.totalTimeMs as number | undefined,
    });
    json(response, 201, created);
    return true;
  }

  const discStartMatch = pathname.match(/^\/api\/collaboration\/discussions\/([^/]+)\/start$/);
  if (discStartMatch) {
    const id = decodePathParam(discStartMatch[1], "discussionId");
    const body = validateAllowedJsonBody(data, ["workspaceBinding", "expectedRevision", "requestId"], "start discussion");
    try {
      const disc = collabStore.getDiscussion(id);
      const rolesById = new Map(host.store.listRoles().map((r) => [r.id, r]));
      const neededBackends = disc.participantRoleIds
        .map((rid) => rolesById.get(rid))
        .filter((r): r is NonNullable<typeof r> => Boolean(r))
        .map((r) => r.backend || r.agentConfig || "none");
      await ensureBackendsReadyForIds(host, neededBackends);
    } catch {
      /* let orchestrator.startDiscussion surface not-found or domain errors */
    }
    const orchestrator = ensureOrchestrator(host);
    json(
      response,
      200,
      orchestrator.startDiscussion(id, {
        expectedRevision: body.expectedRevision as number,
        requestId: body.requestId as string,
      }),
    );
    return true;
  }

  const discResumeMatch = pathname.match(/^\/api\/collaboration\/discussions\/([^/]+)\/resume$/);
  if (discResumeMatch) {
    const id = decodePathParam(discResumeMatch[1], "discussionId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "expectedRevision", "requestId", "rebuildSession"],
      "resume discussion",
    );
    try {
      const disc = collabStore.getDiscussion(id);
      const rolesById = new Map(host.store.listRoles().map((r) => [r.id, r]));
      const neededBackends = disc.participantRoleIds
        .map((rid) => rolesById.get(rid))
        .filter((r): r is NonNullable<typeof r> => Boolean(r))
        .map((r) => r.backend || r.agentConfig || "none");
      await ensureBackendsReadyForIds(host, neededBackends);
    } catch {
      /* let orchestrator.resumeDiscussion surface not-found or domain errors */
    }
    const orchestrator = ensureOrchestrator(host);
    json(
      response,
      200,
      orchestrator.resumeDiscussion(id, {
        expectedRevision: body.expectedRevision as number,
        requestId: body.requestId as string,
        rebuildSession: body.rebuildSession as boolean | undefined,
      }),
    );
    return true;
  }

  const discCancelMatch = pathname.match(/^\/api\/collaboration\/discussions\/([^/]+)\/cancel$/);
  if (discCancelMatch) {
    const id = decodePathParam(discCancelMatch[1], "discussionId");
    const body = validateAllowedJsonBody(data, ["workspaceBinding", "expectedRevision", "requestId"], "cancel discussion");
    const orchestrator = ensureOrchestrator(host);
    json(
      response,
      200,
      await orchestrator.cancelDiscussion(id, {
        expectedRevision: body.expectedRevision as number,
        requestId: body.requestId as string,
      }),
    );
    return true;
  }

  if (pathname === "/api/collaboration/plan-access") {
    const body = validateAllowedJsonBody(data,
      ["workspaceBinding", "taskId", "sourceMessageId", "visibility"], "plan access");
    json(response, 200, { issue: planTaskAccess(host.store, body) });
    return true;
  }

  if (pathname === "/api/collaboration/plans") {
    const body = validateAllowedJsonBody(
      data,
      [
        "workspaceBinding",
        "requestId",
        "taskId",
        "roundId",
        "candidateId",
        "title",
        "body",
        "paths",
        "inputs",
        "acceptance",
        "budget",
        "visibility",
        "sourceMessageId",
        "reviewSource",
      ],
      "create plan",
    );
    const reviewSource = body.reviewSource === undefined ? undefined : await checkFeedbackSource(ensureDevelopmentLoop(host), body);
    const taskIssue = planTaskAccess(host.store, body);
    if (taskIssue) throw new CollaborationError("forbidden", taskIssue);
    const created = await collabStore.createPlan({
      sourceMessageId: body.sourceMessageId as string | undefined,
      requestId: body.requestId as string,
      taskId: body.taskId as string,
      roundId: body.roundId as string,
      candidateId: body.candidateId as string,
      title: body.title as string,
      body: body.body as string,
      paths: body.paths as string[],
      inputs: body.inputs as string[] | undefined,
      acceptance: body.acceptance as string[],
      budget: body.budget,
      visibility: body.visibility as string[] | undefined,
    }, reviewSource);
    json(response, 201, created);
    return true;
  }

  const planVerMatch = pathname.match(/^\/api\/collaboration\/plans\/([^/]+)\/versions$/);
  if (planVerMatch) {
    const planId = decodePathParam(planVerMatch[1], "planId");
    const body = validateAllowedJsonBody(
      data,
      [
        "workspaceBinding",
        "expectedVersion",
        "requestId",
        "taskId",
        "roundId",
        "candidateId",
        "title",
        "body",
        "paths",
        "inputs",
        "acceptance",
        "budget",
        "visibility",
      ],
      "create plan version",
    );
    const created = await collabStore.createPlanVersion(planId, {
      expectedVersion: body.expectedVersion as number,
      requestId: body.requestId as string,
      taskId: body.taskId as string,
      roundId: body.roundId as string,
      candidateId: body.candidateId as string,
      title: body.title as string,
      body: body.body as string,
      paths: body.paths as string[],
      inputs: body.inputs as string[] | undefined,
      acceptance: body.acceptance as string[],
      budget: body.budget,
      visibility: body.visibility as string[] | undefined,
    });
    json(response, 201, created);
    return true;
  }

  const planReviewMatch = pathname.match(/^\/api\/collaboration\/plans\/([^/]+)\/review$/);
  if (planReviewMatch) {
    const planId = decodePathParam(planReviewMatch[1], "planId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "version", "fingerprint", "maxTurns", "timeoutMs", "totalTimeMs"],
      "review plan",
    );
    const { implementationRoleId, reviewRoleId: reviewerId } = collabStore.getConfig();
    if (typeof body.version === "number" && Number.isInteger(body.version) && body.version > 0) {
      const plan = collabStore.getPlan(planId, body.version);
      // A replay of an accepted request still goes to the orchestrator's
      // idempotency check. Check a new submission before probing either CLI.
      if (plan.state === "draft" && plan.fingerprint === body.fingerprint) {
        const missing = [implementationRoleId, reviewerId].filter((id): id is string => !!id &&
          ((plan.visibility.length > 0 && !plan.visibility.includes(id)) ||
            !isRoundVisibleToViewer(host.store!, plan.roundId, id) ||
            (!!plan.sourceMessageId && !canReceiveChat(host.store!, plan.sourceMessageId, id))));
        if (missing.length) {
          const names = missing.map(id => host.store!.getRole(id)?.name ?? "所选成员").join("、");
          throw new CollaborationError("forbidden", names + " 无法查看这份方案或关联任务。请从公开的原消息整理方案，或选择可见范围内的成员。");
        }
      }
    }
    if (reviewerId && host.store.getRole(reviewerId)?.backend === CODEX_BACKEND_ID) {
      await ensureCodexCapabilitiesDiscovered(host);
      if (!bindingsEqual(getWorkspaceBinding(host), data.workspaceBinding)) {
        json(response, 409, { error: "项目已切换，请刷新后重试", code: "WORKSPACE_CHANGED" });
        return true;
      }
    }
    const orchestrator = ensureOrchestrator(host);
    const updated = await orchestrator.reviewPlan(planId, {
      requestId: body.requestId as string,
      version: body.version as number,
      fingerprint: body.fingerprint as string,
      maxTurns: body.maxTurns as number | undefined,
      timeoutMs: body.timeoutMs as number | undefined,
      totalTimeMs: body.totalTimeMs as number | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  const planDecisionMatch = pathname.match(/^\/api\/collaboration\/plans\/([^/]+)\/decision$/);
  if (planDecisionMatch) {
    const planId = decodePathParam(planDecisionMatch[1], "planId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "version", "fingerprint", "expectedRevision", "decision", "reason", "viewerRoleId"],
      "decide plan",
    );
    const updated = collabStore.decidePlan(planId, {
      requestId: body.requestId as string,
      version: body.version as number,
      fingerprint: body.fingerprint as string,
      expectedRevision: body.expectedRevision as number,
      decision: body.decision as "approve" | "reject",
      reason: body.reason as string | null | undefined,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  if (pathname === "/api/collaboration/knowledge") {
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "text", "sourceRefs", "visibility", "requestId"],
      "create knowledge",
    );
    const created = createKnowledge(host.store, {
      text: body.text as string,
      sourceRefs: body.sourceRefs as never,
      visibility: body.visibility as string[] | undefined,
      requestId: body.requestId as string,
    });
    json(response, 201, created);
    return true;
  }

  const knConfirmMatch = pathname.match(/^\/api\/collaboration\/knowledge\/([^/]+)\/confirm$/);
  if (knConfirmMatch) {
    const id = decodePathParam(knConfirmMatch[1], "knowledgeId");
    const body = validateAllowedJsonBody(data, ["workspaceBinding", "expectedVersion", "requestId"], "confirm knowledge");
    json(
      response,
      200,
      confirmKnowledge(host.store, id, {
        expectedVersion: body.expectedVersion as number,
        requestId: body.requestId as string,
      }),
    );
    return true;
  }

  const knInvalidateMatch = pathname.match(/^\/api\/collaboration\/knowledge\/([^/]+)\/invalidate$/);
  if (knInvalidateMatch) {
    const id = decodePathParam(knInvalidateMatch[1], "knowledgeId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "expectedVersion", "requestId", "reason"],
      "invalidate knowledge",
    );
    json(
      response,
      200,
      invalidateKnowledge(host.store, id, {
        expectedVersion: body.expectedVersion as number,
        requestId: body.requestId as string,
        reason: body.reason as string,
      }),
    );
    return true;
  }

  return false;
}

async function handleDevelopmentGet(
  host: WorkspaceHost,
  url: URL,
  response: ServerResponse,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/development")) return false;
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }
  const devLoop = ensureDevelopmentLoop(host);
  await devLoop.waitForShortMutations();
  const viewerRoleId = parseOptionalViewerRoleId(host, url);

  if (url.pathname === "/api/development/rounds") {
    json(response, 200, devLoop.listRounds(viewerRoleId));
    return true;
  }
  const roundMatch = url.pathname.match(/^\/api\/development\/rounds\/([^/]+)$/);
  if (roundMatch) {
    const id = decodePathParam(roundMatch[1], "developmentRoundId");
    json(response, 200, devLoop.getRound(id, viewerRoleId));
    return true;
  }
  return false;
}

async function handleDevelopmentPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (!pathname.startsWith("/api/development")) return false;
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }

  const expectedBinding = getWorkspaceBinding(host);
  if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
    json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
    return true;
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  const rollback = pathname.match(/^\/api\/development\/(rounds|direct-builds)\/([^/]+)\/rollback$/);
  if (rollback) {
    const body = validateAllowedJsonBody(data,
      ["workspaceBinding", "viewerRoleId", "confirmed", "paths"], "rollback adoption");
    if (body.viewerRoleId !== "owner") throw new CollaborationError("forbidden", "仅项目拥有者可回退");
    if (body.confirmed !== true) throw new CollaborationError("invalid_input", "请先确认回退范围");
    const kind = rollback[1] === "rounds" ? "round" : "direct";
    const id = decodePathParam(rollback[2], "adoptionId");
    const history = getApplyHistory(host.store, kind, id);
    if (!history || JSON.stringify(history.paths) !== JSON.stringify(body.paths)) {
      throw new CollaborationError("conflict", "采纳范围已经变化，请刷新后重新确认");
    }
    json(response, 200, rollbackAppliedChanges(host.store, kind, id));
    return true;
  }

  const devLoop = ensureDevelopmentLoop(host);

  if (pathname === "/api/development/rounds") {
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "planId", "version", "fingerprint", "commands", "viewerRoleId"],
      "freeze development round",
    );
    const { round, created } = await devLoop.freezeRound({
      requestId: body.requestId as string,
      planId: body.planId as string,
      version: body.version as number,
      fingerprint: body.fingerprint as string,
      commands: body.commands,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, created ? 201 : 200, round);
    return true;
  }

  // One explicit owner action runs a single frozen round up to the adoption gate.
  // Existing /dispatch, /submit and /verify stay available for manual recovery.
  const executeMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/execute$/);
  if (executeMatch) {
    const id = decodePathParam(executeMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(data,
      ["workspaceBinding", "expectedRevision", "manifestHash", "viewerRoleId", "confirmed"], "execute round");
    if (body.viewerRoleId !== "owner") throw new CollaborationError("forbidden", "仅项目拥有者可启动实施");
    if (body.confirmed !== true) throw new CollaborationError("invalid_input", "请确认实施和独立验收");
    const guard = () => {
      if (host.store !== devLoop.store || !bindingsEqual(getWorkspaceBinding(host), expectedBinding)) {
        throw new CollaborationError("conflict", "已切换项目，流程已暂停");
      }
    };
    const frozen = devLoop.getRound(id);
    if (frozen.manifestHash !== body.manifestHash) throw new CollaborationError("conflict", "方案已变更");
    if (frozen.state !== "frozen") {
      // A second tab or a repeated click must not start another worker or resume a stopped job.
      json(response, 200, frozen);
      return true;
    }
    if (frozen.revision !== body.expectedRevision) throw new CollaborationError("stale_revision", "轮次已变更");
    const roles = [frozen.manifest.implementationRoleId, frozen.manifest.reviewRoleId];
    await ensureBackendsReadyForIds(host, roles.map(roleId => {
      const role = devLoop.store.getRole(roleId);
      return role?.backend && role.backend !== "none" ? role.backend : role?.agentConfig || CODEX_BACKEND_ID;
    }));
    guard();
    const action = (step: string, expectedRevision: number) => ({
      requestId: `atelier-${step}-${id}`, expectedRevision, manifestHash: frozen.manifestHash, viewerRoleId: "owner",
    });
    let current = await devLoop.dispatchRound(id, action("dispatch", frozen.revision));
    guard();
    if (current.state === "dispatched" && current.jobState === "succeeded") {
      current = await devLoop.submitRound(id, action("submit", current.revision));
      guard();
      if (current.state === "submitted") {
        current = await devLoop.verifyRound(id, action("verify", current.revision));
      }
    }
    json(response, 200, current);
    return true;
  }

  const dispatchMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/dispatch$/);
  if (dispatchMatch) {
    const id = decodePathParam(dispatchMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "viewerRoleId"],
      "dispatch development round",
    );
    const updated = await devLoop.dispatchRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  const submitMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/submit$/);
  if (submitMatch) {
    const id = decodePathParam(submitMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "report", "viewerRoleId"],
      "submit development round",
    );
    const updated = await devLoop.submitRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      report: body.report,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  const verifyMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/verify$/);
  if (verifyMatch) {
    const id = decodePathParam(verifyMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "viewerRoleId"],
      "verify development round",
    );
    try {
      const round = devLoop.getRound(id);
      const reviewRole = host.store?.getRole(round.manifest.reviewRoleId);
      const frozenReviewBackend = (
        round.manifest as { reviewConfig?: { backend?: string } }
      ).reviewConfig?.backend;
      const reviewBackendId =
        frozenReviewBackend ??
        (reviewRole?.backend && reviewRole.backend !== "none"
          ? reviewRole.backend
          : reviewRole?.agentConfig || CODEX_BACKEND_ID);
      await ensureBackendsReadyForIds(host, [reviewBackendId]);
    } catch {
      /* let devLoop.verifyRound surface not-found or domain errors */
    }
    const updated = await devLoop.verifyRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  const retryMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/retry$/);
  if (retryMatch) {
    const id = decodePathParam(retryMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "viewerRoleId"],
      "retry development round",
    );
    const created = await devLoop.retryRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, created);
    return true;
  }

  const applyMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/apply$/);
  if (applyMatch) {
    const id = decodePathParam(applyMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "confirmed", "viewerRoleId", "closeAfterApply", "reviewDigest"],
      "apply development round",
    );
    const applied = await devLoop.applyRound(id, {
      reviewDigest: body.reviewDigest as string | undefined,
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      confirmed: body.confirmed,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    if (body.closeAfterApply === true && applied.state === "applied" &&
        applied.closure.status !== "complete" && !applied.closure.operationId &&
        host.store === devLoop.store && bindingsEqual(getWorkspaceBinding(host), expectedBinding)) {
      try {
        const closed = await devLoop.closeRound(id, {
          requestId: `atelier-close-${id}`, expectedRevision: applied.revision, manifestHash: applied.manifestHash,
          confirmed: true, viewerRoleId: body.viewerRoleId as string | undefined,
        });
        json(response, 200, closed);
      } catch (error) {
        // The write already succeeded. Never tell the client to repeat the adoption.
        json(response, 200, { ...applied, closureWarning: error instanceof Error ? error.message : "收尾未完成" });
      }
      return true;
    }
    json(response, 200, applied);
    return true;
  }

  const closeMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/close$/);
  if (closeMatch) {
    const id = decodePathParam(closeMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "confirmed", "viewerRoleId"],
      "close development round",
    );
    const closed = await devLoop.closeRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      confirmed: body.confirmed,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, closed);
    return true;
  }

  const recoverCloseMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/close\/recover$/);
  if (recoverCloseMatch) {
    const id = decodePathParam(recoverCloseMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "confirmed", "viewerRoleId"],
      "recover development round closure",
    );
    const recovered = await devLoop.recoverRoundClosure(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      confirmed: body.confirmed,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, recovered);
    return true;
  }

  return false;
}

function deriveRolesWithProviderStatus(host: WorkspaceHost) {
  if (!host.store) return [];
  const roles = host.store.listRoles();
  const codexStatus = deriveCodexStatus(host);
  const dshStatus = ensureDsh(host).getStatus();
  const queue = ensureQueue(host);
  const activeJobs = queue.list().filter((j) => j.state === "starting" || j.state === "running");
  const activeRoleIds = new Set<string>();
  const provider = new ProviderStore(host.store);
  for (const job of activeJobs) {
    if (job.agentRequestId) {
      const req = provider.getAgentRequest(job.agentRequestId);
      if (req) activeRoleIds.add(req.roleId);
    }
  }
  const capabilities = hostCapabilities(host);
  return roles.map((role) => {
    // An empty catalog before the first probe is not a model mismatch.
    // Keep the role unavailable until the regular preflight has succeeded.
    if ((role.backend === CODEX_BACKEND_ID || role.agentConfig === CODEX_BACKEND_ID || role.agentConfig === "codex") &&
        codexStatus.executableConfigured && !codexStatus.checkedAt && !activeRoleIds.has(role.id)) {
      return { ...role, configValid: undefined, configReason: null,
        providerStatus: isCheckingCodex(host) ? "checking" : "unchecked" };
    }
    const mismatch = codexStatus.status === "ready" && codexSelectionIssue(role, codexStatus.discoveredModels);
    const configCheck = mismatch ? { valid: false, reason: mismatch } : isRoleBackendConfigValid(role, capabilities);
    const configFields = {
      configValid: configCheck.valid,
      configReason: configCheck.reason ?? null,
    };
    const api = role.backend === OPENAI_API_BACKEND_ID || role.backend === DEEPSEEK_API_BACKEND_ID;
    if (role.backend === AGY_BACKEND_ID || api) {
      const cap = capabilities.find(entry => entry.id === role.backend);
      const status = cap?.statusKind;
      const providerStatus = activeRoleIds.has(role.id) ? "running"
        : status === "auth_required" ? "auth_required"
        : status === "error" ? "error"
        : !configCheck.valid || !cap?.available || cap.credentialConfigured === false ? "unconfigured"
        : status === "ready" ? "ready"
        : api ? "configured" : "unconfigured";
      return { ...role, ...configFields, providerStatus };
    }
    if (role.backend === DSH_BACKEND_ID || role.agentConfig === DSH_BACKEND_ID) {
      const providerStatus = !dshStatus.available || !configCheck.valid
        ? ("unconfigured" as const)
        : activeRoleIds.has(role.id)
          ? ("running" as const)
          : ("ready" as const);
      return { ...role, ...configFields, providerStatus };
    }
    if (role.agentConfig !== CODEX_BACKEND_ID && role.agentConfig !== "codex" && role.backend !== CODEX_BACKEND_ID) {
      return { ...role, ...configFields };
    }
    const providerStatus = !codexStatus.executableConfigured
      ? ("unconfigured" as const)
      : activeRoleIds.has(role.id)
        ? ("running" as const)
        : codexStatus.status;
    return {
      ...role,
      ...configFields,
      providerStatus,
    };
  });
}

async function dispatchChatMentions(
  host: WorkspaceHost,
  message: { id: string; body: string; conversationId?: string; audience?: string[]; mentions: string[]; requestId?: string | null },
): Promise<Record<string, unknown>> {
  if (!host.store) {
    return { status: "blocked", code: "UNBOUND_WORKSPACE", reason: "bind a workspace first" };
  }
  // Even a copy of the same project can have the same IDs. Pin the actual
  // open store across backend discovery, context preparation and dispatch.
  const dispatchStore = host.store;
  const switched = { status: "blocked", code: "STALE_WORKSPACE", reason: "当前项目已切换，请回到原项目核对消息和任务后再继续。" };
  const persisted = host.store.db
    .prepare("SELECT * FROM message_dispatches WHERE message_id = ? AND project_id = ?")
    .get(message.id, host.store.projectId) as Record<string, unknown> | undefined;
  if (persisted) {
    return {
      status: String(persisted.status),
      ...(persisted.mode ? { mode: String(persisted.mode) } : {}),
      ...(persisted.code ? { code: String(persisted.code) } : {}),
      ...(persisted.reason ? { reason: String(persisted.reason) } : {}),
      messageId: String(persisted.message_id),
      ...(persisted.discussion_id ? { discussionId: String(persisted.discussion_id) } : {}),
      ...(persisted.candidate_id ? { candidateId: String(persisted.candidate_id) } : {}),
      targets: JSON.parse(String(persisted.targets_json ?? "[]")) as unknown[],
    };
  }
  const uniqueMentions = Array.from(new Set(message.mentions));
  if (uniqueMentions.length > 2) {
    return {
      status: "blocked",
      code: "TOO_MANY_MENTIONS",
      reason: "bounded chat dispatch supports at most 2 @mentions per message",
    };
  }

  if (uniqueMentions.some(id => !canReceiveChat(host.store!, message.id, id))) {
    return { status: "blocked", code: "SCOPE_MISMATCH", reason: "所选成员无法查看这条消息或关联任务" };
  }
  const visibility = Array.from(new Set([...uniqueMentions, ...(message.audience ?? [])]));
  if (Buffer.byteLength(message.body) > MAX_AGENT_PROMPT_UTF8_BYTES) {
    return { status: "blocked", code: "PROMPT_TOO_LONG", reason: "本轮消息过长，无法完整发送。请拆成多条消息后重试。" };
  }
  const rolesById = new Map(host.store.listRoles().map((r) => [r.id, r]));
  const targetBackends = uniqueMentions
    .map((rid) => rolesById.get(rid))
    .filter((r): r is NonNullable<typeof r> => Boolean(r))
    .map((r) => r.backend || r.agentConfig || "none");
  const groupIssue = discussionGroupIssue(targetBackends);
  if (groupIssue) return { status: "blocked", code: "MIXED_DISCUSSION_BACKENDS", reason: groupIssue };
  await ensureBackendsReadyForIds(host, targetBackends);
  if (host.store !== dispatchStore) return switched;
  await ensureCodexCapabilitiesDiscovered(host);
  if (host.store !== dispatchStore) return switched;
  await ensureAgyCapabilitiesDiscovered(host);
  if (host.store !== dispatchStore) return switched;
  const capabilities = hostCapabilities(host);
  const codexStatus = deriveCodexStatus(host);
  const dshStatus = ensureDsh(host).getStatus();
  const agyStatus = deriveAgyStatus(host);

  const targets: Array<{
    roleId: string;
    backend: string;
    provider: string | null;
    model: string | null;
    effort: string | null;
    configVersion: number;
    memberConfigFingerprint: string;
    memberGeneration?: number;
  }> = [];

  for (const targetRoleId of uniqueMentions) {
    const role = rolesById.get(targetRoleId);
    if (!role) {
      return {
        status: "blocked",
        code: "UNKNOWN_ROLE",
        reason: `mentioned role '${targetRoleId}' does not exist`,
      };
    }
    const effectiveBackend = role.backend || role.agentConfig || "none";
    if (effectiveBackend === "none") {
      return {
        status: "blocked",
        code: "PREREQUISITE_MISSING",
        reason: `role '${role.id}' has no execution backend configured`,
      };
    }
    const cfgCheck = isRoleBackendConfigValid(role, capabilities);
    if (!cfgCheck.valid) {
      return {
        status: "blocked",
        code: "INVALID_ROLE_CONFIG",
        reason: `role '${role.id}' has invalid backend config: ${cfgCheck.reason ?? "invalid"}`,
      };
    }
    if (effectiveBackend === CODEX_BACKEND_ID && !codexStatus.executableConfigured) {
      return {
        status: "blocked",
        code: "BACKEND_UNAVAILABLE",
        reason: `codex-app-server executable is not configured for role '${role.id}'`,
      };
    }
    if (effectiveBackend === DSH_BACKEND_ID && !dshStatus.available) {
      return {
        status: "blocked",
        code: "BACKEND_UNAVAILABLE",
        reason: `deepseek-harness is unavailable for role '${role.id}'`,
      };
    }
    if (effectiveBackend === AGY_BACKEND_ID && !agyStatus.available) {
      return {
        status: "blocked",
        code: "BACKEND_UNAVAILABLE",
        reason: agyStatus.reason ?? `agy is unavailable for role '${role.id}'`,
      };
    }

    const normalizedCfg = validateRoleBackendConfig(role, capabilities);
    const memberRuntime = getMemberRuntimeSnapshot(host.store).members.find((m) => m.roleId === role.id);
    targets.push({
      roleId: role.id,
      backend: normalizedCfg.backend,
      provider: normalizedCfg.provider,
      model: normalizedCfg.model,
      effort: normalizedCfg.effort,
      configVersion: normalizedCfg.configVersion,
      memberConfigFingerprint: computeMemberConfigFingerprint(normalizedCfg),
      memberGeneration: memberRuntime && memberRuntime.generation > 0 ? memberRuntime.generation : 1,
    });
  }

  const isModelApiTarget = targets.length > 0 && targets.every(
    (t) => t.backend === OPENAI_API_BACKEND_ID || t.backend === DEEPSEEK_API_BACKEND_ID,
  );
  if (isModelApiTarget) {
    const candidate = getActiveProjectDiscussionScope(host.store) ?? (await ensureProjectDiscussionScope(host.store));
    if (host.store !== dispatchStore) return switched;
    for (const target of targets) {
      if (target.backend === OPENAI_API_BACKEND_ID || target.backend === DEEPSEEK_API_BACKEND_ID) {
        const cfg = target.backend === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
        if (!resolveModelApiKey(target.backend, cfg ?? undefined)) {
          return {
            status: "blocked",
            code: "BACKEND_UNAVAILABLE",
            reason: `missing API key credential for ${target.backend} (role '${target.roleId}'); 0 outbound requests sent`,
          };
        }
      }
    }
    const queue = ensureQueue(host);
    const providerStore = new ProviderStore(host.store);
    const trigger = host.store.getMessage(message.id);
    const instruction = contextMessageBody(host.store, trigger.id, trigger.body, uniqueMentions[0], visibility);
    const history = chatHistory(host.store, trigger, visibility);
    const budget = MAX_AGENT_PROMPT_UTF8_BYTES - Buffer.byteLength(instruction);
    const heading = chatTaskHeading(host.store, trigger.id, visibility, budget);
    const promptBody = heading + recentChatText(history, budget - Buffer.byteLength(heading), "discussion") + instruction;
    const jobs: string[] = [];
    const messageId = message.id;
    for (const target of targets) {
      const { request } = await providerStore.createAgentRequest({
        requestId: `chat-mention-req:${message.id}:${target.roleId}`,
        taskId: candidate.taskId,
        roundId: candidate.roundId,
        roleId: target.roleId,
        candidateId: candidate.candidateId,
        sessionId: null,
        conversationId: message.conversationId,
        prompt: promptBody,
        backend: target.backend,
        provider: target.provider,
        model: target.model ?? "unknown",
        effort: target.effort,
        memberConfigVersion: target.configVersion,
        memberConfigFingerprint: target.memberConfigFingerprint,
        purpose: "planning",
        visibility,
      });
      if (host.store !== dispatchStore) return switched;
      const job = queue.submitModelChat({
        taskId: candidate.taskId,
        roundId: candidate.roundId,
        backend: target.backend,
        backendVersion: MODEL_API_BACKEND_VERSION,
        requestId: `chat-mention-job:${message.id}:${target.roleId}`,
        agentRequestId: request.id,
      }, () => {
        if (host.queue !== queue || host.store !== queue.workspace || host.hostLifecycle?.isStoppingOrStopped() ||
            host.delegations?.exclusive) return false;
        const current = queue.workspace.getRole(target.roleId);
        return !!current && effectiveRoleBackend(current) === target.backend &&
          current.configVersion === target.configVersion && canReceiveChat(queue.workspace, messageId, current.id);
      });
      jobs.push(job.id);
    }
    const mode = uniqueMentions.length === 1 ? "single_mention" : "bounded_discussion";
    host.store.db.prepare(
      "INSERT OR IGNORE INTO message_dispatches (" +
      "message_id, project_id, request_id, status, mode, code, reason, discussion_id, candidate_id, targets_json, created_at" +
      ") VALUES (?, ?, ?, 'dispatched', ?, NULL, NULL, NULL, ?, ?, ?)",
    ).run(
      message.id,
      host.store.projectId,
      message.requestId ?? null,
      mode,
      candidate.candidateId,
      JSON.stringify(targets),
      new Date().toISOString(),
    );
    return {
      status: "dispatched",
      mode,
      candidateId: candidate.candidateId,
      jobIds: jobs,
      targets,
    };
  }

  // P3-T04: Route normal project group chat @mentions through the dedicated read-only system_project_discussion scope
  // instead of implicitly picking the last ready development candidate.
  const discussionScope =
    getActiveProjectDiscussionScope(host.store) ?? (await ensureProjectDiscussionScope(host.store));
  if (host.store !== dispatchStore) return switched;
  const candidate = {
    taskId: discussionScope.taskId,
    roundId: discussionScope.roundId,
    candidateId: discussionScope.candidateId,
  };

  try {
    const orch = ensureOrchestrator(host);
    const discussion = await orch.collabStore.createDiscussion({
      requestId: `chat-mention-disc:${message.id}`,
      messageId: message.id,
      taskId: candidate.taskId,
      roundId: candidate.roundId,
      candidateId: candidate.candidateId,
      participantRoleIds: uniqueMentions,
      participantConfigs: targets,
      visibility,
      maxTurns: uniqueMentions.length,
    });
    if (host.store !== dispatchStore) return switched;

    if (discussion.state === "prepared") {
      orch.startDiscussion(discussion.id, {
        expectedRevision: discussion.revision,
        requestId: `chat-mention-start:${message.id}`,
      });
    }

    const mode = uniqueMentions.length === 1 ? "single_mention" : "bounded_discussion";
    host.store.db.prepare(
      "INSERT OR IGNORE INTO message_dispatches (" +
      "message_id, project_id, request_id, status, mode, code, reason, discussion_id, candidate_id, targets_json, created_at" +
      ") VALUES (?, ?, ?, 'dispatched', ?, NULL, NULL, ?, ?, ?, ?)",
    ).run(
      message.id,
      host.store.projectId,
      message.requestId ?? null,
      mode,
      discussion.id,
      candidate.candidateId,
      JSON.stringify(targets),
      new Date().toISOString(),
    );

    return {
      status: "dispatched",
      mode,
      messageId: message.id,
      discussionId: discussion.id,
      candidateId: candidate.candidateId,
      targets,
    };
  } catch (err) {
    return {
      status: "blocked",
      code: "DISPATCH_PREREQUISITE_ERROR",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

// Keep file search consistent when the owner opens the board from another
// conversation. Reuse the existing scans, omit content and skip active rows,
// whose paths are already in directBuilds. Prefer recent changes on large projects.
function boardFilePaths(builds: Awaited<ReturnType<typeof listDirectBuilds>>, activeConversationId: string) {
  const index: Record<string, { updatedAt: string; paths: string[] }> = Object.create(null);
  let remaining = 128 * 1024;
  let entries = 0;
  for (let i = builds.length - 1; i >= 0 && remaining > 0 && entries < 256; i--) {
    const build = builds[i];
    if (build.conversationId === activeConversationId || !build.files.length) continue;
    const paths: string[] = [];
    for (const { path } of build.files.slice(0, 64)) {
      if (!path || path.length > 1024) continue;
      const bytes = Buffer.byteLength(path);
      if (bytes > remaining) break;
      remaining -= bytes;
      paths.push(path);
    }
    if (paths.length) {
      index[build.id] = { updatedAt: build.updatedAt, paths };
      entries++;
    }
  }
  return index;
}

function listWorkspaceCandidates(store: WorkspaceStore, viewerRounds?: ReturnType<typeof buildProjection>["roundDetails"]): Array<{
  candidateId: string;
  taskId: string;
  roundId: string;
  state: string;
  sourcePath: string;
  inputHashes?: Array<{ path: string; hash: string }>;
  materialsCleaned?: true;
}> {
  const cleanedIds = new Set(
    readAllStoredResources(store)
      .filter((r) => r.kind === "candidate" && r.cleanupState === "cleaned")
      .map((r) => r.producerId),
  );
  const rows = store.db
    .prepare("SELECT result FROM requests WHERE key LIKE '__pa_internal__:candidate_id:%' ORDER BY key ASC")
    .all() as Array<{ result: string }>;
  const out: Array<{
    candidateId: string;
    taskId: string;
    roundId: string;
    state: string;
    sourcePath: string;
    inputHashes?: Array<{ path: string; hash: string }>;
    materialsCleaned?: true;
  }> = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.result) as Record<string, unknown>;
      if (
        parsed.projectId === store.projectId &&
        typeof parsed.candidateId === "string" &&
        typeof parsed.taskId === "string" &&
        typeof parsed.roundId === "string" &&
        typeof parsed.state === "string"
      ) {
        // Exclude restricted candidates before opening their baseline files.
        if (viewerRounds) {
          const round = viewerRounds[parsed.roundId];
          if (round?.taskId !== parsed.taskId || round.summaryRef.status === "unauthorized") continue;
        }
        let inputHashes: Array<{ path: string; hash: string }> | undefined;
        if (!cleanedIds.has(parsed.candidateId)) {
          const basePath = join(store.dataPath, "workspaces", parsed.candidateId, "baseline.json");
          if (existsSync(basePath)) {
            const baseJson = JSON.parse(readFileSync(basePath, "utf8")) as {
              entries?: Array<{ path?: string; sha256?: string }>;
            };
            if (Array.isArray(baseJson.entries)) {
              inputHashes = baseJson.entries
                .filter((e): e is { path: string; sha256: string } => typeof e.path === "string" && typeof e.sha256 === "string")
                .map((e) => ({ path: e.path, hash: e.sha256 }));
            }
          }
        }
        out.push({
          candidateId: parsed.candidateId,
          taskId: parsed.taskId,
          roundId: parsed.roundId,
          state: parsed.state,
          sourcePath:
            typeof parsed.sourcePath === "string"
              ? parsed.sourcePath
              : join(store.dataPath, "workspaces", parsed.candidateId, "source"),
          ...(inputHashes ? { inputHashes } : {}),
          ...(cleanedIds.has(parsed.candidateId) ? { materialsCleaned: true as const } : {}),
        });
      }
    } catch {
      /* ignore corrupt */
    }
  }
  return out;
}

async function handleQueuePost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  const isQueueRoute = pathname === "/api/queue" || pathname.startsWith("/api/queue/");
  if (!isQueueRoute || !host.store) return false;

  const expectedBinding = getWorkspaceBinding(host);
  if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
    json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
    return true;
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  const queue = ensureQueue(host);
  if (pathname === "/api/queue") {
    const allowed = new Set([
      "workspaceBinding",
      "taskId",
      "roundId",
      "backend",
      "backendVersion",
      "requestId",
      "agentRequestId",
    ]);
    for (const key of Object.keys(data)) {
      if (!allowed.has(key)) {
        throw new QueueError("INVALID_INPUT", `queue submit request contains unexpected field '${key}'`);
      }
    }
    for (const key of ["taskId", "roundId", "backend", "backendVersion", "requestId"] as const) {
      if (!(key in data)) {
        throw new QueueError("INVALID_INPUT", `queue submit request missing required field '${key}'`);
      }
    }
    let agentRequestId: string | null | undefined;
    if ("agentRequestId" in data) {
      if (data.agentRequestId !== null && typeof data.agentRequestId !== "string") {
        throw new QueueError("INVALID_INPUT", "agentRequestId must be a string or null");
      }
      agentRequestId = data.agentRequestId as string | null;
    }
    const { job, created } = queue.submitResult({
      taskId: data.taskId as string,
      roundId: data.roundId as string,
      backend: data.backend as string,
      backendVersion: data.backendVersion as string,
      requestId: data.requestId as string,
      ...(agentRequestId !== undefined ? { agentRequestId } : {}),
    });
    json(response, created ? 201 : 200, job);
    return true;
  }
  if (pathname === "/api/queue/start") {
    const supplied = Object.hasOwn(data, "expectedJobId");
    assertExactRequestFields(data, supplied ? ["expectedJobId"] : [], "queue start request");
    const expected = data.expectedJobId;
    if (supplied && (typeof expected !== "string" || !expected.trim())) {
      throw new QueueError("INVALID_INPUT", "请指定要启动的队列项。");
    }
    const started = await queue.startNext(typeof expected === "string" ? expected : undefined, "manual");
    if (supplied && !started) {
      json(response, 409, { error: "队首已变化，请刷新执行队列后再操作。", code: "QUEUE_HEAD_CHANGED" });
      return true;
    }
    json(response, 200, started);
    return true;
  }
  const cancelMatch = pathname.match(/^\/api\/queue\/([^/]+)\/cancel$/);
  if (cancelMatch) {
    assertExactRequestFields(data, [], "queue cancel request");
    const job = await queue.cancel(decodePathParam(cancelMatch[1], "job id"));
    json(response, 200, job);
    return true;
  }
  const recoverMatch = pathname.match(/^\/api\/queue\/([^/]+)\/recover$/);
  if (recoverMatch) {
    assertExactRequestFields(data, [], "queue recover request");
    const job = await queue.recover(decodePathParam(recoverMatch[1], "job id"));
    new CollaborationStore(queue.workspace).reconcileRecoveredJobs(job.id);
    json(response, 200, job);
    return true;
  }
  const ackMatch = pathname.match(/^\/api\/queue\/([^/]+)\/acknowledge$/);
  if (ackMatch) {
    const req = assertExactRequestFields(
      data,
      ["requestId", "allowNewExecution"],
      "queue acknowledge request",
    );
    const job = queue.acknowledgeUnknown(decodePathParam(ackMatch[1], "job id"), {
      requestId: req.requestId as string,
      allowNewExecution: req.allowNewExecution as true,
    });
    json(response, 200, job);
    return true;
  }
  json(response, 404, { error: "not found" });
  return true;
}

interface TailscaleEnableResult {
  ok: boolean;
  enabled: boolean;
  remoteUrl: string | null;
  magicDnsUrl: string | null;
  port: number;
  pairedDeviceCount: number;
  tailscale: TailscaleStatus;
}

// Chromium can connect speculatively and send the first request much later.
// Node's idle keep-alive reaper misses these connections. Left open, the
// renderer can even reuse them to reconnect its event stream during exit.
function createWorkspaceServer(handle: (request: IncomingMessage, response: ServerResponse) => void) {
  const pending = new Set<Socket>();
  const server: Server = createHttpServer((request, response) => {
    pending.delete(request.socket);
    if (!server.listening) {
      response.shouldKeepAlive = false;
      json(response, 503, { error: "service is shutting down", code: "SERVICE_STOPPING" });
      return;
    }
    // A request already in progress must finish before its connection is reaped.
    response.once("finish", () => {
      if (!server.listening) setImmediate(() => server.closeIdleConnections());
    });
    handle(request, response);
  });
  server.on("connection", socket => {
    pending.add(socket);
    socket.once("close", () => pending.delete(socket));
  });
  return Object.assign(server, {
    stopListening: () => new Promise<void>(done => {
      server.close(() => done());
      for (const socket of pending) socket.destroy();
      server.closeIdleConnections();
    }),
  });
}

interface RemoteAccessRuntime {
  trustedOrigins: Set<string>;
  tailscaleOrigins: Set<string>;
  pairingStore: OneTimePairingStore;
  remoteStore: RemoteAccessStore;
  tailscaleServer: ReturnType<typeof createWorkspaceServer> | null;
  remoteUrl: string | null;
  magicDnsUrl: string | null;
  primaryOrigin: string | null;
  enableTailscale: (options?: { port?: number }) => Promise<TailscaleEnableResult>;
  closeTailscaleListener: () => Promise<void>;
  disableTailscale: () => Promise<void>;
}

const serverSseHubMap = new WeakMap<ReturnType<typeof createHttpServer>, SseHub>();
const serverRemoteRuntimeMap = new WeakMap<Server, RemoteAccessRuntime>();

function readSseStateSnapshot(host: WorkspaceHost): SseStateSnapshot | null {
  const store = host.store;
  if (!store || store.workspaceMode === "restored-read-only") return null;
  const epoch = getHostRuntime(host).epoch;
  // These two single-row lookups use the existing active-job indexes. A
  // transition into/out of execution can also affect per-round status in
  // /api/state, whereas progress increments only require the workbench.
  const activity = store.db.prepare(`
    SELECT
      (SELECT id || ':' || state FROM run_queue_jobs WHERE project_id = ?
       AND state IN ('starting','running') LIMIT 1) AS job,
      (SELECT id || ':' || state FROM runs WHERE project_id = ?
       AND state IN ('created','starting','running') LIMIT 1) AS run
  `).get(store.projectId, store.projectId)!;
  const stamp = `${epoch}:${activity.job ?? ""}:${activity.run ?? ""}`;
  const changes = store.hasTable("workspace_changes")
    ? store.db.prepare("SELECT revision, state_revision FROM workspace_changes WHERE id = 1").get()
    : undefined;
  if (changes) {
    return {
      queueFingerprint: `${epoch}:${Number(changes.revision) - Number(changes.state_revision)}`,
      stateFingerprint: `${stamp}:${changes.state_revision}`,
    };
  }
  // Old workspaces have no revision row. SQLite's counters cover writes on
  // both this connection and other connections without scanning messages
  // (messages is workspace-local and has no project_id column).
  const version = store.db.prepare(
    "SELECT total_changes() AS local, (SELECT data_version FROM pragma_data_version) AS external",
  ).get()!;
  return { queueFingerprint: stamp, stateFingerprint: `${stamp}:${version.local}:${version.external}` };
}

// A Codex turn can persist progress and a final answer as separate rows.
// Annotate only rows in the visible tail which have a matching attempt.
// Legacy imports and messages without an attempt keep normal reply behavior.
function annotateProgress(store: WorkspaceStore, messages: ReturnType<WorkspaceStore["listMessages"]>) {
  const turns = messages.flatMap(m => m.source ? [m.source.turnId] : []);
  if (!turns.length || !store.hasTable("agent_attempts")) return messages;
  // There is no session/turn index on older databases. Read the project
  // index once per page rather than joining the whole history per message.
  const rows = store.db.prepare(
    "SELECT session_id, turn_id, attempt, result_message_id FROM agent_attempts " +
    "WHERE project_id = ? AND turn_id IN (SELECT value FROM json_each(?))",
  ).all(store.projectId, JSON.stringify(turns));
  const results = new Map(rows.map(row => [JSON.stringify([row.session_id, row.turn_id, row.attempt]), row.result_message_id]));
  return messages.map(m => {
    if (!m.source) return m;
    const key = JSON.stringify([m.source.sessionId, m.source.turnId, m.source.attempt]);
    return results.has(key) && results.get(key) !== m.id ? { ...m, progress: true } : m;
  });
}

function hasActiveWorkForRole(store: WorkspaceStore, roleId: string): boolean {
  if (store.hasTable("direct_builds")) {
    const activeBuild = store.db
      .prepare(
        "SELECT 1 AS found FROM direct_builds WHERE project_id = ? AND role_id = ? AND state = 'running' LIMIT 1",
      )
      .get(store.projectId, roleId) as { found?: number } | undefined;
    if (activeBuild?.found) return true;
  }
  if (store.hasTable("run_queue_jobs") && store.hasTable("agent_requests")) {
    const activeJob = store.db
      .prepare(
        "SELECT 1 AS found FROM run_queue_jobs q " +
          "JOIN agent_requests ar ON ar.id = q.agent_request_id " +
          "WHERE q.project_id = ? AND ar.role_id = ? AND q.state IN ('queued', 'starting', 'running') LIMIT 1",
      )
      .get(store.projectId, roleId) as { found?: number } | undefined;
    if (activeJob?.found) return true;
  }
  if (store.hasTable("collaboration_steps")) {
    const activeStep = store.db
      .prepare(
        "SELECT 1 AS found FROM collaboration_steps " +
          "WHERE project_id = ? AND role_id = ? AND state IN ('reserved', 'queued', 'running') LIMIT 1",
      )
      .get(store.projectId, roleId) as { found?: number } | undefined;
    if (activeStep?.found) return true;
  }
  if (store.hasTable("collaboration_discussions")) {
    const activeDiscs = store.db
      .prepare(
        "SELECT participant_role_ids_json FROM collaboration_discussions " +
          "WHERE project_id = ? AND state IN ('prepared', 'running')",
      )
      .all(store.projectId) as Array<{ participant_role_ids_json?: string }>;
    for (const row of activeDiscs) {
      if (typeof row.participant_role_ids_json !== "string") continue;
      try {
        const parsed = JSON.parse(row.participant_role_ids_json) as unknown;
        if (Array.isArray(parsed) && parsed.includes(roleId)) {
          return true;
        }
      } catch {
        /* ignore malformed json */
      }
    }
  }
  return false;
}

export function createApp(host: WorkspaceHost, options: ServerOptions) {
  configureHostBackends(host);
  const staticRoot = options.staticDir ?? resolve("apps/web/dist");
  const sseHub = new SseHub({
    getSnapshot: () => readSseStateSnapshot(host),
  });
  const trustedOrigins = new Set<string>(parseTrustedOriginsEnv());
  if (options.origin) {
    trustedOrigins.add(options.origin);
  }
  if (options.extraAllowedOrigins) {
    for (const orig of options.extraAllowedOrigins) {
      trustedOrigins.add(orig);
    }
  }
  const effectiveOptions: ServerOptions = {
    ...options,
    extraAllowedOrigins: trustedOrigins,
  };
  const pairingStore = new OneTimePairingStore();
  const remoteStore =
    host.remoteAccessStore ??
    new RemoteAccessStore({ dataRoot: process.env.PA_DESKTOP_DATA_ROOT?.trim() || null });
  const isExtraTokenValid = (candidate: string) => remoteStore.isValidDeviceToken(candidate);
  const tailscaleOrigins = new Set<string>();
  const listenTailscale = (tsServer: Server, port: number, bindIp: string): Promise<number> =>
    new Promise<number>((resolvePort, rejectPort) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE" && port !== 0) {
          tsServer.once("error", rejectPort);
          tsServer.listen(0, bindIp, () => {
            tsServer.off("error", rejectPort);
            const addr = tsServer.address();
            if (!addr || typeof addr === "string") {
              rejectPort(new Error("failed to resolve Tailscale listener address"));
              return;
            }
            resolvePort(addr.port);
          });
          return;
        }
        rejectPort(err);
      };
      tsServer.once("error", onError);
      tsServer.listen(port, bindIp, () => {
        tsServer.off("error", onError);
        const addr = tsServer.address();
        if (!addr || typeof addr === "string") {
          rejectPort(new Error("failed to resolve Tailscale listener address"));
          return;
        }
        resolvePort(addr.port);
      });
    });
  const closeTailscaleListener = async () => {
    const activeTsServer = remoteRuntime.tailscaleServer;
    remoteRuntime.tailscaleServer = null;
    remoteRuntime.remoteUrl = null;
    remoteRuntime.magicDnsUrl = null;
    for (const orig of tailscaleOrigins) {
      trustedOrigins.delete(orig);
    }
    tailscaleOrigins.clear();
    if (activeTsServer) {
      await activeTsServer.stopListening();
    }
  };
  const remoteRuntime: RemoteAccessRuntime = {
    trustedOrigins,
    tailscaleOrigins,
    pairingStore,
    remoteStore,
    tailscaleServer: null,
    remoteUrl: null,
    magicDnsUrl: null,
    primaryOrigin: options.origin ?? null,
    enableTailscale: async (enableOptions?: { port?: number }) => {
      const detector = host.tailscaleDetector ?? detectTailscaleStatus;
      const tailscale = await detector();
      const currentConfig = remoteStore.getConfig();
      if (!tailscale.running || !tailscale.selfIp || !isTailscaleIpv4(tailscale.selfIp)) {
        return {
          ok: false,
          enabled: false,
          remoteUrl: null,
          magicDnsUrl: null,
          port: currentConfig.port,
          pairedDeviceCount: currentConfig.pairedDeviceCount,
          tailscale,
        };
      }
      if (remoteRuntime.tailscaleServer !== null) {
        return {
          ok: true,
          enabled: true,
          remoteUrl: remoteRuntime.remoteUrl,
          magicDnsUrl: remoteRuntime.magicDnsUrl,
          port: currentConfig.port,
          pairedDeviceCount: currentConfig.pairedDeviceCount,
          tailscale,
        };
      }
      const requestedPort =
        typeof enableOptions?.port === "number" &&
        Number.isInteger(enableOptions.port) &&
        enableOptions.port >= 0 &&
        enableOptions.port <= 65535
          ? enableOptions.port
          : currentConfig.port;
      const bindIp = tailscale.selfIp;
      const tsServer = createWorkspaceServer(requestListener);
      const actualPort = await listenTailscale(tsServer, requestedPort, bindIp);
      remoteStore.setEnabled(true, actualPort);
      const remoteUrl = `http://${bindIp}:${actualPort}`;
      const magicDnsUrl = tailscale.dnsName ? `https://${tailscale.dnsName}` : null;
      trustedOrigins.add(remoteUrl);
      tailscaleOrigins.add(remoteUrl);
      if (magicDnsUrl) {
        trustedOrigins.add(magicDnsUrl);
        tailscaleOrigins.add(magicDnsUrl);
      }
      remoteRuntime.tailscaleServer = tsServer;
      remoteRuntime.remoteUrl = remoteUrl;
      remoteRuntime.magicDnsUrl = magicDnsUrl;
      const updatedConfig = remoteStore.getConfig();
      return {
        ok: true,
        enabled: true,
        remoteUrl,
        magicDnsUrl,
        port: actualPort,
        pairedDeviceCount: updatedConfig.pairedDeviceCount,
        tailscale,
      };
    },
    closeTailscaleListener,
    disableTailscale: async () => {
      await closeTailscaleListener();
      remoteStore.setEnabled(false);
    },
  };
  let pendingProjectWrites = 0;
  let changingProject = 0;
  let bindingRequest: IncomingMessage | undefined;
  const requestListener = async (request: IncomingMessage, response: ServerResponse) => {
    let projectWrite = false;
    let switching = false;
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
        const target = normalize(join(staticRoot, url.pathname === "/" ? "index.html" : url.pathname.slice(1)));
        if (!target.startsWith(normalize(staticRoot)) || !serveStatic(target, response)) {
          json(response, 404, { error: "not found" });
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/auth/pair") {
        if (!checkOriginAndHost(request, effectiveOptions, response, trustedOrigins)) {
          return;
        }
        if (host.hostLifecycle?.isStoppingOrStopped()) {
          json(response, 503, { error: "service is shutting down", code: "SERVICE_STOPPING" });
          return;
        }
        const data = await readJson(request);
        const code = typeof data.code === "string" ? data.code : "";
        if (!code || !pairingStore.redeem(code)) {
          json(response, 401, { error: "配对码无效或已过期" });
          return;
        }
        const label =
          typeof data.label === "string" && data.label.trim()
            ? data.label.trim()
            : "Android / Mobile";
        const issued = remoteStore.issueDeviceToken(label);
        json(response, 200, { token: issued.token, persistent: true, deviceId: issued.id });
        return;
      }
      if (
        isNewCodexRoute(url.pathname) ||
        url.pathname.startsWith("/api/collaboration") ||
        url.pathname.startsWith("/api/development")
      ) {
        const providedToken = request.headers["x-pa-token"];
        if (providedToken === undefined || providedToken === "") {
          json(response, 403, { error: "missing local session token", code: "FORBIDDEN" });
          return;
        }
        if (!authorized(request, effectiveOptions, isExtraTokenValid)) {
          json(response, 401, { error: "invalid local session token", code: "UNAUTHORIZED" });
          return;
        }
        if (request.headers.origin !== undefined && !sameOrigin(request, effectiveOptions, trustedOrigins)) {
          json(response, 403, { error: "origin rejected", code: "FORBIDDEN" });
          return;
        }
      } else if (!authorized(request, effectiveOptions, isExtraTokenValid)) {
        const authStatus = isBackupOrRestoreRoute(url.pathname) ? 403 : 401;
        json(response, authStatus, { error: "missing or invalid local session token" });
        return;
      }
      if (url.pathname === "/api/delegations" || url.pathname.startsWith("/api/delegations/")) {
        await delegationRoute(host, request, response, url, effectiveOptions.token, () => getWorkspaceBinding(host),
          { loop: () => ensureDevelopmentLoop(host), busy: () => changingProject > 0 || !!getHostRuntime(host).busyOperation,
            otherWrites: () => pendingProjectWrites > 0 }, () => sseHub.emitStateChanged("delegation"));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/events") {
        if (!checkOriginAndHost(request, effectiveOptions, response, trustedOrigins)) {
          return;
        }
        if (host.hostLifecycle?.isStoppingOrStopped()) {
          json(response, 503, { error: "service is shutting down", code: "SERVICE_STOPPING" });
          return;
        }
        sseHub.addClient(request, response);
        return;
      }
      if (
        request.method === "POST" ||
        request.method === "PUT" ||
        request.method === "PATCH" ||
        request.method === "DELETE"
      ) {
        response.on("finish", () => {
          if (response.statusCode >= 200 && response.statusCode < 300) {
            if (url.pathname === "/api/storage/preview" || url.pathname === "/api/backups/verify") {
              return;
            }
            if (
              url.pathname === "/api/queue" ||
              url.pathname.startsWith("/api/queue/") ||
              url.pathname.startsWith("/api/agent-approvals") ||
              url.pathname.startsWith("/api/agent-sessions")
            ) {
              sseHub.emitQueueChanged(url.pathname);
            }
            sseHub.emitStateChanged(url.pathname);
          }
        });
      }
      if (request.method === "GET" && url.pathname === "/api/lifecycle") {
        json(
          response,
          200,
          host.hostLifecycle?.getState() ?? { phase: "running", error: null, activity: { busy: false, reasons: [] } },
        );
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/remote/tailscale") {
        const detector = host.tailscaleDetector ?? detectTailscaleStatus;
        const tailscale = await detector();
        const remoteConfig = remoteStore.getConfig();
        json(response, 200, {
          tailscale,
          enabled: remoteRuntime.tailscaleServer !== null,
          remoteUrl: remoteRuntime.remoteUrl,
          magicDnsUrl: remoteRuntime.magicDnsUrl,
          port: remoteConfig.port,
          pairedDeviceCount: remoteConfig.pairedDeviceCount,
        });
        return;
      }
      if (
        request.method === "GET" &&
        (await handleSupervisorGet(
          host,
          request,
          url,
          effectiveOptions,
          response,
          trustedOrigins,
          () => remoteRuntime.remoteUrl,
        ))
      ) {
        return;
      }
      if (request.method !== "GET" && host.hostLifecycle?.isStoppingOrStopped()) {
        json(response, 503, { error: "service is shutting down", code: "SERVICE_STOPPING" });
        return;
      }
      const delegationSensitive = /^\/api\/(?:workspace|queue|runs|development|collaboration|direct-builds|conversations|backups|storage|candidates|restores?|agent-requests|agent-sessions|agent-approvals|reviews)(?:\/|$)/.test(url.pathname);
      if (request.method !== "GET" && (delegationSensitive ||
          /^\/api\/(?:messages|roles|tasks|rounds|execution)(?:\/|$)/.test(url.pathname))) {
        const switchingWorkspace = /^\/api\/(workspace|backups|storage|restores?)(?:\/|$)/.test(url.pathname);
        // A binding is exclusive in both directions, even while waiting for the body,
        // backend discovery, or the old host's shutdown.
        const binding = url.pathname === "/api/workspace";
        if (bindingRequest || (binding && pendingProjectWrites > 0)) {
          json(response, 409, { code: "RESOURCE_BUSY", error: "正在切换项目或处理项目数据，请稍后重试。" });
          return;
        }
        if (delegationSensitive && (switchingWorkspace ? host.delegations?.busy : host.delegations?.exclusive &&
            !url.pathname.startsWith("/api/agent-approvals/") && !url.pathname.endsWith("/cancel"))) {
          json(response, 409, { code: "ACTIVE_RUN", error: "助手正在工作，请先暂停或取消托管再切换或执行其他任务。" });
          return;
        }
        if (binding) bindingRequest = request;
        if (switchingWorkspace) { switching = true; changingProject++; }
        // Keep the gap between request validation, asynchronous project
        // switching or backend discovery, and durable queue admission closed.
        pendingProjectWrites++;
        projectWrite = true;
      }
      if (request.method === "GET" && (await handleBackendsGet(host, request, url, effectiveOptions, response))) {
        return;
      }
      const timeline = url.pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
      if (request.method === "GET" && (timeline || url.pathname === "/api/conversations/messages/search")) {
        if (!checkOriginAndHost(request, effectiveOptions, response, trustedOrigins)) return;
        if (!host.store) {
          json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
          return;
        }
        const viewer = parseWorkspaceViewer(host, url);
        if (timeline) {
          readTimeline(host.store, decodePathParam(timeline[1], "conversationId"),
            viewer, url, response, getWorkspaceBinding(host));
        } else {
          readProjectMessages(host.store, viewer, url, response, getWorkspaceBinding(host));
        }
        return;
      }
      const workbenchOnly = url.pathname === "/api/workbench";
      if (request.method === "GET" && (url.pathname === "/api/state" || workbenchOnly)) {
        const activeOnly = url.searchParams.get("messages") === "active";
        const limit = activeOnly && url.searchParams.has("limit") ? messageLimit(url) : undefined;
        if (!host.store) {
          json(response, 200, {
            bound: false,
            changeSeq: sseHub.sequence,
            workspaceMode: null,
            restoreId: null,
            restoreInfo: null,
            capabilities: null,
            workspaceBinding: getWorkspaceBinding(host),
            hostLifecycle: host.hostLifecycle?.getState() ?? null,
          });
          return;
        }
        const roleId = parseWorkspaceViewer(host, url);
        const requestedConvIdRaw = url.searchParams.get("conversationId");
        const requestedConvId =
          requestedConvIdRaw !== null && requestedConvIdRaw.trim().length > 0
            ? requestedConvIdRaw.trim()
            : undefined;
        // A second window may rebind and close this store at either await.
        // Finish the async reads before assembling one synchronous snapshot.
        const reading = host.store;
        const readBinding = getWorkspaceBinding(host);
        const changedDuringRead = () => {
          if (reading === host.store && reading.db.isOpen && bindingsEqual(getWorkspaceBinding(host), readBinding)) {
            return false;
          }
          json(response, 409, { code: "WORKSPACE_CHANGED", error: "项目已切换，请刷新后重试。" });
          return true;
        };
        let rawBuilds: Awaited<ReturnType<typeof listDirectBuilds>>;
        try {
          await ensureDevelopmentLoop(host).waitForShortMutations();
          if (changedDuringRead()) return;
          rawBuilds = await listDirectBuilds(reading);
        } catch (error) {
          if (changedDuringRead()) return;
          throw error;
        }
        if (changedDuringRead()) return;
        if (roleId && !reading.hasRole(roleId)) {
          json(response, 403, { error: "unknown role" }); return;
        }
        const conversations = reading.listConversations(roleId);
        const validRequest = !activeOnly || conversations.some(c => c.id === requestedConvId);
        const activeConversationId = (validRequest ? requestedConvId : undefined) ?? conversations[0]?.id ?? DEFAULT_CONVERSATION_ID;
        const builds = rawBuilds.filter(build => !roleId || reading.isMessageVisible(build.messageId, roleId));
        const provider = new ProviderStore(host.store);
        const collabStore = new CollaborationStore(host.store);
        const plans = collabStore.listPlans(roleId);
        // Resolve links after the asynchronous file scans, against the same
        // viewer-filtered plan snapshot used for cards and inbox summaries.
        const successors = reviewSuccessors(host.store);
        const visiblePlanIds = new Set(plans.map(plan => plan.planId));
        const successor = (key: string) => {
          const planId = successors.get(key);
          return planId && visiblePlanIds.has(planId) ? planId : undefined;
        };
        const projectBuilds = builds.map(build => ({
          ...build,
          supersededByPlanId: successor("direct:" + build.id),
          applyHistory: !roleId && ["applied", "ready"].includes(build.state)
            ? getApplyHistory(host.store!, "direct", build.id) : undefined,
        }));
        const visibleAgentRequests = provider.listAgentRequests(roleId);
        const visibleReqIds = new Set(visibleAgentRequests.map((r) => r.id));
        const allQueueJobs = ensureQueue(host).list();
        const hiddenRunIds = new Set<string>();
        const visibleQueueJobs = roleId
          ? allQueueJobs.filter((j) => {
              if (j.agentRequestId && !visibleReqIds.has(j.agentRequestId)) {
                if (j.runId) hiddenRunIds.add(j.runId);
                return false;
              }
              return true;
            })
          : allQueueJobs;
        const queueAcknowledgedIds = visibleQueueJobs
          .filter(job => job.state === "interrupted_unknown" && ensureQueue(host).isUnknownAcknowledged(job.id))
          .map(job => job.id);
        const visibleRuns = roleId
          ? ensureRuns(host).runs.list().filter((r) => !hiddenRunIds.has(r.id))
          : ensureRuns(host).runs.list();
        const runtimeState = getHostRuntime(host);
        const observedSummaryFailures = new Map<string, ObservedSummaryFailure>();
        for (const [key, failure] of runtimeState.summaryVerificationFailures.entries()) {
          if (failure.projectId !== host.store.projectId) continue;
          const currentMeta = readSummaryLocatorMetadata(host.store, failure.roundId);
          if (
            currentMeta &&
            currentMeta.version === failure.locatorVersion &&
            currentMeta.contentHash === failure.locatorContentHash
          ) {
            observedSummaryFailures.set(failure.roundId, failure);
          } else {
            runtimeState.summaryVerificationFailures.delete(key);
          }
        }
        const graph = buildProjection(host.store, { viewerRoleId: roleId, observedSummaryFailures });
        const developmentRounds = ensureDevelopmentLoop(host).listRounds(roleId).map(round => ({
          ...round,
          supersededByPlanId: successor("round:" + round.id),
          applyHistory: !roleId && ["applied", "apply_conflict"].includes(round.state)
            ? getApplyHistory(reading, "round", round.id) : undefined,
        }));
        const discussions = collabStore.listDiscussions(roleId);
        const messageConversations = new Map<string, string>();
        const sources = [...plans.map(p => p.sourceMessageId), ...discussions.map(d => d.triggerMessageId)].filter(Boolean);
        if (sources.length && reading.db.prepare("PRAGMA table_info(messages)").all().some(c => c.name === "conversation_id")) {
          const rows = reading.db.prepare(
            "SELECT id, conversation_id FROM messages WHERE id IN (SELECT value FROM json_each(?)) " +
            "AND (? IS NULL OR audience = '' OR instr(',' || audience || ',', ',' || ? || ',') > 0)",
          ).all(JSON.stringify(sources), roleId ?? null, roleId ?? null);
          for (const row of rows) messageConversations.set(String(row.id), String(row.conversation_id ?? DEFAULT_CONVERSATION_ID));
        }
        // Both endpoints share one visibility-filtered projection. A queue-only
        // refresh omits chat history, candidates, sessions and handoff payloads.
        const workbench = {
          bound: true,
          changeSeq: sseHub.sequence,
          workspaceBinding: readBinding,
          conversations,
          queue: visibleQueueJobs,
          queueAcknowledgedIds,
          runs: visibleRuns,
          workSummary: summarizeWork({ graph, plans, discussions, rounds: developmentRounds, jobs: visibleQueueJobs,
            direct: projectBuilds, conversations, messageConversations, queueAcknowledgedIds, includeUnlinked: !roleId }),
        };
        if (workbenchOnly) {
          json(response, 200, workbench);
          return;
        }
        const tasks = host.store.listTasks();
        const taskLabels = roleId
          ? new Map(graph.nodes.filter(node => node.kind === "task").map(node => [node.id, node.label]))
          : undefined;
        const handoffs = host.store.listConversationHandoffs(activeConversationId, roleId).filter(h =>
          !roleId || (h.targetMessageId && host.store!.isMessageVisible(h.targetMessageId, roleId) &&
            (!h.taskId || graph.taskConversations[h.taskId]?.includes(h.toConversationId)) &&
            h.sourceMessageIds.every(id => host.store!.isMessageVisible(id, roleId))),
        );
        const page = limit === undefined ? undefined
          : reading.listMessagePage({ conversationId: activeConversationId, roleId, limit, includeSendReceipts: !roleId });
        json(response, 200, {
          ...workbench,
          workspace: host.store.info(),
          workspaceMode: host.store.workspaceMode,
          restoreId: host.store.restoreId,
          restoreInfo: host.store.restoreInfo,
          capabilities: buildCapabilities(host.store),
          roles: deriveRolesWithProviderStatus(host),
          activeConversationId,
          handoffs,
          directBuilds: projectBuilds.filter(build => build.conversationId === activeConversationId),
          taskFilePaths: roleId ? undefined : boardFilePaths(projectBuilds, activeConversationId),
          messages: page ? annotateProgress(reading, page.messages) : reading.listMessages(roleId, activeOnly ? activeConversationId : requestedConvId),
          sendReceipts: page?.sendReceipts,
          messagePage: page?.messagePage,
          tasks: taskLabels ? tasks.filter(task => taskLabels.has(task.id))
            .map(task => ({ ...task, title: taskLabels.get(task.id)! })) : tasks,
          candidates: listWorkspaceCandidates(host.store, roleId ? graph.roundDetails : undefined),
          graph,
          codexStatus: deriveCodexStatus(host),
          agyStatus: deriveAgyStatus(host),
          agentRequests: visibleAgentRequests,
          agentSessions: provider.listSessions(undefined, roleId),
          agentApprovals: provider.listApprovals(undefined, roleId),
          collaboration: {
            config: collabStore.getConfig(), discussions, plans,
            knowledge: listKnowledge(host.store, roleId),
            developmentRounds,
          },
          developmentRounds,
          spaceOperations: new SpaceManager(host.store, { lifecycle: resolveLifecycleProvider(host) }).listOperations(),
          hostLifecycle: host.hostLifecycle?.getState() ?? null,
        });
        return;
      }
      if (request.method === "GET" && (await handleCollaborationGet(host, url, response))) {
        return;
      }
      if (
        request.method === "GET" &&
        (await handleConversationsGet(host, request, url, effectiveOptions, response, trustedOrigins))
      ) {
        return;
      }
      if (request.method === "GET" && (await handleDevelopmentGet(host, url, response))) {
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/workspace/lease") {
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        json(response, 200, await readWriteLease(host.store));
        return;
      }
      const storageCtx = {
        host,
        getHostRuntime,
        getWorkspaceBinding,
        resolveLifecycleProvider,
      };
      if (request.method === "GET" && (await handleStorageGet(storageCtx, url, response))) {
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/reviews/")) {
        if (!checkOriginAndHost(request, effectiveOptions, response, trustedOrigins)) return;
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        await reviewGet(ensureDevelopmentLoop(host), url, response);
        return;
      }
      const candidateDiffMatch = url.pathname.match(/^\/api\/candidates\/([^/]+)\/diff$/);
      if (request.method === "GET" && candidateDiffMatch) {
        requireReviewOwner(url, url.searchParams.get("viewerRoleId") ?? "owner");
        if (!checkOriginAndHost(request, effectiveOptions, response, trustedOrigins)) {
          return;
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(candidateDiffMatch[1]);
        } catch {
          throw new WorkspaceError("INVALID_INPUT", "malformed candidate id");
        }
        json(
          response,
          200,
          await buildCandidateDiffPreview(host.store, decodedId, {
            includeUnscopedCandidateFiles: isDirectBuildCandidate(host.store, decodedId),
          }),
        );
        return;
      }
      const candidateMatch = url.pathname.match(/^\/api\/candidates\/([^/]+)$/);
      if (request.method === "GET" && candidateMatch) {
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(candidateMatch[1]);
        } catch {
          throw new WorkspaceError("INVALID_INPUT", "malformed candidate id");
        }
        const store = host.store;
        const roleId = parseWorkspaceViewer(host, url);
        const candidate = await getCandidate(store, decodedId);
        if (roleId && !isRoundVisibleToViewer(store, candidate.roundId, roleId)) {
          throw new CollaborationError("forbidden", "当前角色无权查看该候选副本");
        }
        json(response, 200, candidate);
        return;
      }
      const objectMatch = url.pathname.match(/^\/api\/objects\/([0-9a-f]{64})$/);
      if (request.method === "GET" && objectMatch && host.store) {
        const roleId = parseWorkspaceViewer(host, url);
        if (roleId && !host.store.attachmentVisible(roleId, objectMatch[1])) {
          json(response, 403, { error: "attachment is not visible to this role" }); return;
        }
        const bytes = host.store.readAttachment(objectMatch[1]);
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length });
        response.end(bytes);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/runs" && host.store) {
        json(response, 200, ensureRuns(host).runs.list());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/queue") {
        if (url.search.length > 0) {
          throw new QueueError("INVALID_INPUT", "GET /api/queue does not accept query parameters");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        json(response, 200, ensureQueue(host).list());
        return;
      }
      const runLogMatch = url.pathname.match(/^\/api\/runs\/([0-9a-f-]{36})\/logs$/);
      if (request.method === "GET" && runLogMatch && host.store) {
        const stream = url.searchParams.get("stream");
        if (stream !== "stdout" && stream !== "stderr") {
          json(response, 400, { error: "stream must be stdout or stderr" }); return;
        }
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const chunk = ensureRuns(host).runs.log(runLogMatch[1], stream, offset);
        json(response, 200, {
          bytes_base64: chunk.bytes.toString("base64"), next_offset: chunk.nextOffset,
          total: chunk.total, truncated: chunk.truncated,
          ...(chunk.materialsCleaned
            ? { materialsCleaned: true, cleanupNote: chunk.cleanupNote ?? "原运行材料已清理" }
            : {}),
        });
        return;
      }
      if (request.method === "DELETE" && (await handleBackendsDelete(host, request, url, effectiveOptions, response))) {
        return;
      }
      const deleteRoleMatch = url.pathname.match(/^\/api\/roles\/([^/]+)$/);
      if (request.method === "DELETE" && deleteRoleMatch) {
        if (!checkOriginAndHost(request, effectiveOptions, response, trustedOrigins)) {
          return;
        }
        if (!host.store) {
          json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
          return;
        }
        if (host.store.workspaceMode === "restored-read-only") {
          json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
          return;
        }
        const targetRoleId = decodePathParam(deleteRoleMatch[1], "roleId");
        if (hasActiveWorkForRole(host.store, targetRoleId)) {
          json(response, 409, {
            error: "该成员当前有活动任务，请先等待完成或取消后再删除",
            code: "ROLE_BUSY",
          });
          return;
        }
        const result = host.store.deleteRole(targetRoleId);
        onMemberConfigOrRoleChanged(host.store, targetRoleId, "removed");
        json(response, 200, result);
        return;
      }
      if (
        (request.method === "PATCH" || request.method === "DELETE") &&
        (await handleConversationMutation(host, request, url, effectiveOptions, response, trustedOrigins, getWorkspaceBinding))
      ) {
        return;
      }
      if (request.method !== "POST") { json(response, 405, { error: "read-only" }); return; }
      if (
        !url.pathname.startsWith("/api/collaboration") &&
        !url.pathname.startsWith("/api/development") &&
        !sameOrigin(request, effectiveOptions, trustedOrigins)
      ) {
        json(response, 403, { error: "origin rejected" });
        return;
      }
      const data = await readJson(request);
      if (url.pathname === "/api/messages" &&
          (data.mode === "build" || data.autoDispatch || (Array.isArray(data.mentions) && data.mentions.length))) {
        if (host.delegations?.exclusive) {
          json(response, 409, { code: "ACTIVE_RUN", error: "托管进行中，请等本次任务结束后再派发。" });
          return;
        }
      }
      if (url.pathname === "/api/remote/tailscale/enable") {
        const result = await remoteRuntime.enableTailscale({
          port: typeof data.port === "number" ? data.port : undefined,
        });
        if (!result.ok) {
          json(response, 400, {
            error: "未检测到运行中的 Tailscale，请先安装并登录 Tailscale",
            tailscale: result.tailscale,
          });
          return;
        }
        json(response, 200, {
          enabled: result.enabled,
          remoteUrl: result.remoteUrl,
          magicDnsUrl: result.magicDnsUrl,
          port: result.port,
          pairedDeviceCount: result.pairedDeviceCount,
          tailscale: result.tailscale,
        });
        return;
      }
      if (url.pathname === "/api/remote/tailscale/disable") {
        await remoteRuntime.disableTailscale();
        json(response, 200, {
          enabled: false,
          remoteUrl: null,
        });
        return;
      }
      if (url.pathname === "/api/remote/devices/revoke") {
        const { revokedCount } = remoteStore.revokeAllDevices();
        json(response, 200, {
          revokedCount,
          pairedDeviceCount: 0,
        });
        return;
      }
      if (url.pathname === "/api/remote/pair") {
        const { code, expiresAt } = pairingStore.issue();
        const baseOrigin =
          remoteRuntime.remoteUrl ??
          remoteRuntime.primaryOrigin ??
          options.origin ??
          (request.socket?.localPort ? `http://127.0.0.1:${request.socket.localPort}` : "");
        const pairUrl = `${baseOrigin}/?pair=${code}`;
        json(response, 200, { code, expiresAt, pairUrl });
        return;
      }
      if (await handleSupervisorPost(host, url.pathname, data, response, () => remoteRuntime.remoteUrl)) {
        return;
      }
      if (await handleUnboundBackendsPost(host, url.pathname, data, response)) {
        return;
      }
      const runtimeState = getHostRuntime(host);
      if (url.pathname === "/api/workspace") {
        if (runtimeState.busyOperation) {
          json(response, 409, { error: `operation '${runtimeState.busyOperation}' is in progress`, code: "RESOURCE_BUSY" });
          return;
        }
        const root = typeof data.path === "string" ? data.path : "";
        if (!root) throw new Error("project path is required");
        if (host.store && resolve(host.store.root) !== resolve(root)) {
          if (
            ensureRuns(host).runs.active() ||
            ensureQueue(host).list().some((job) => job.state === "starting" || job.state === "running")
          ) {
            json(response, 409, { error: "an active run belongs to the current workspace", code: "ACTIVE_RUN" });
            return;
          }
          if (await readWriteLease(host.store)) {
            json(response, 409, { error: "a write lease is held in the current workspace", code: "LEASE_HELD" });
            return;
          }
        }
        const name = typeof data.name === "string" && data.name ? data.name : "Personal Agent 工作区";
        const prevStore = host.store;
        const current = prevStore && resolve(prevStore.root) === resolve(root);
        let nextStore: WorkspaceStore;
        if ("expectedProjectId" in data || "expectedWorkspaceMode" in data) {
          const expectedProjectId = data.expectedProjectId;
          const expectedWorkspaceMode = "expectedWorkspaceMode" in data ? data.expectedWorkspaceMode : "read-write";
          if (expectedWorkspaceMode !== "read-write" && expectedWorkspaceMode !== "restored-read-only") {
            json(response, 409, { code: "WORKSPACE_MODE_INVALID", error: "无法确认要打开的项目类型，请重新选择。" });
            return;
          }
          if (typeof expectedProjectId !== "string" || !expectedProjectId.trim()) {
            json(response, 409, { code: "RECENT_UNVERIFIED", error: "最近记录缺少项目身份，请手动选择原目录。" });
            return;
          }
          try {
            if (current && (prevStore.projectId !== expectedProjectId || prevStore.workspaceMode !== expectedWorkspaceMode)) {
              throw new Error("workspace identity or mode mismatch");
            }
            nextStore = current ? prevStore : WorkspaceStore.open(root, { expectedProjectId, expectedWorkspaceMode });
          } catch {
            const kind = expectedWorkspaceMode === "restored-read-only" ? "恢复副本" :
              "expectedWorkspaceMode" in data ? "原项目" : "最近项目";
            json(response, 409, { code: "RECENT_UNAVAILABLE", error: `无法核实${kind}。若移动了目录，请恢复到原路径，或选择其他项目。` });
            return;
          }
        } else {
          try {
            nextStore = current ? prevStore : existsSync(join(resolve(root), ".personal-agent"))
              ? WorkspaceStore.open(root) : WorkspaceStore.initialize(root, name, []);
          } catch (error) {
            if (!(error instanceof Error) || error.message !== "workspace ownership does not match its root") throw error;
            json(response, 409, { code: "WORKSPACE_MOVED", error: "项目记录的目录与当前位置不符。请恢复到原路径，或选择其他项目。" });
            return;
          }
        }
        if (prevStore && prevStore !== nextStore) {
          host.queue?.stopAutomaticChats();
          host.delegations?.close();
          host.delegations = undefined;
          await host.developmentLoop?.close();
          await host.orchestrator?.close();
          await host.queue?.close();
          await host.codex?.close();
          await host.agy?.close();
          await host.openAiApi?.close();
          await host.deepSeekApi?.close();
          await host.runner?.close();
          prevStore.close();
          host.developmentLoop = undefined;
          host.orchestrator = undefined;
          host.runs = undefined;
          host.runner = undefined;
          host.queue = undefined;
          host.codex = undefined;
          host.agy = undefined;
          host.openAiApi = undefined;
          host.deepSeekApi = undefined;
        }
        host.store = nextStore;
        configureHostBackends(host);
        if (nextStore !== prevStore && nextStore.workspaceMode !== "restored-read-only") {
          const needed = new Set<string>(nextStore.listRoles().map(role => role.backend));
          const local = [CODEX_BACKEND_ID, AGY_BACKEND_ID].filter(id => needed.has(id));
          if (local.length) void ensureBackendsReadyForIds(host, local).then(() => {
            if (host.store === nextStore && nextStore.db.isOpen) sseHub.emitStateChanged("backend-auto-discovery");
          }).catch(() => undefined);
        }
        json(response, 201, {
          bound: true,
          workspace: host.store.info(),
          workspaceMode: host.store.workspaceMode,
          restoreId: host.store.restoreId,
          restoreInfo: host.store.restoreInfo,
          capabilities: buildCapabilities(host.store),
          workspaceBinding: getWorkspaceBinding(host),
        });
        return;
      }
      if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
      if ((url.pathname === "/api/conversations" || /^\/api\/conversations\/[^/]+\/handoff$/.test(url.pathname)) &&
          "workspaceBinding" in data && !bindingsEqual(getWorkspaceBinding(host), data.workspaceBinding)) {
        json(response, 409, { code: "WORKSPACE_CHANGED", error: "项目已切换，请刷新后重试。" });
        return;
      }
      if (
        await handleConversationsPost(
          host,
          request,
          url.pathname,
          data,
          effectiveOptions,
          response,
          trustedOrigins,
        )
      ) {
        return;
      }
      if (url.pathname.startsWith("/api/reviews/") || url.pathname === "/api/execution/preview") {
        await reviewPost(host, ensureDevelopmentLoop(host), url, data, () => getWorkspaceBinding(host), response);
        if (url.pathname.endsWith("/feedback") && response.statusCode === 200) sseHub.emitStateChanged("review_feedback");
        if (url.pathname.endsWith("/discard") && response.statusCode === 200) sseHub.emitStateChanged("direct_build_discarded");
        return;
      }
      if (await handleQueuePost(host, url.pathname, data, response)) {
        return;
      }
      if (await handleCodexPost(host, url.pathname, data, response, getWorkspaceBinding)) {
        return;
      }
      if (await handleCollaborationPost(host, url.pathname, data, response)) {
        return;
      }
      if (await handleDevelopmentPost(host, url.pathname, data, response)) {
        if (url.pathname.endsWith("/rollback") && response.statusCode === 200) sseHub.emitStateChanged("adoption_reverted");
        return;
      }
      if (await handleStoragePost(storageCtx, url.pathname, data, response)) {
        return;
      }
      if (host.store.workspaceMode === "restored-read-only") {
        json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
        return;
      }
      // A second window can rebind the host while a message or plan is in transit.
      if (["/api/messages", "/api/tasks", "/api/rounds", "/api/candidates"].includes(url.pathname) &&
          "workspaceBinding" in data && !bindingsEqual(getWorkspaceBinding(host), data.workspaceBinding)) {
        json(response, 409, { error: "项目已切换，请重新打开原项目后再试。", code: "WORKSPACE_CHANGED" });
        return;
      }
      if (url.pathname === "/api/candidates") {
        if ("beforeCommit" in data || "afterReadyMetadata" in data || "options" in data) {
          throw new WorkspaceError("INVALID_INPUT", "test hooks are not accepted over HTTP");
        }
        // Binding is transport metadata, validated above. Keep candidate validation strict.
        const { workspaceBinding: _binding, ...candidateRequest } = data;
        const candidate = await createCandidate(host.store, candidateRequest as unknown as CandidateRequest);
        json(response, 201, candidate);
        return;
      }
      if (url.pathname === "/api/workspace/lease/acquire") {
        const lease = await acquireWriteLease(host.store, data as unknown as AcquireLeaseRequest);
        json(response, 201, lease);
        return;
      }
      if (url.pathname === "/api/workspace/lease/release") {
        const released = await releaseWriteLease(host.store, data as unknown as ReleaseLeaseRequest);
        json(response, 200, released);
        return;
      }
      if (await handleAgyPost(host, url.pathname, data, response)) {
        return;
      }
      if (url.pathname === "/api/roles") {
        if ((data.backend ?? data.agentConfig) === CODEX_BACKEND_ID) {
          await ensureCodexCapabilitiesDiscovered(host);
        } else if ((data.backend ?? data.agentConfig) === DSH_BACKEND_ID) {
          await ensureDsh(host).check();
        } else if ((data.backend ?? data.agentConfig) === AGY_BACKEND_ID) {
          await ensureAgyCapabilitiesDiscovered(host);
        }
        let validated: ReturnType<typeof validateRoleBackendConfig>;
        try {
          validated = validateRoleBackendConfig(
            {
              backend: typeof data.backend === "string" ? data.backend : undefined,
              agentConfig: typeof data.agentConfig === "string" ? data.agentConfig : undefined,
              provider: typeof data.provider === "string" || data.provider === null ? data.provider : undefined,
              model: typeof data.model === "string" || data.model === null ? data.model : undefined,
              effort: typeof data.effort === "string" || data.effort === null ? data.effort : undefined,
            },
            hostCapabilities(host),
          );
        } catch (err) {
          json(response, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
        json(response, 201, host.store.addRole({
          name: String(data.name ?? ""),
          kind: data.kind as "implementation" | "review" | "discussion",
          agentConfig: validated.backend === "none" ? "none" : validated.backend,
          backend: validated.backend,
          provider: validated.provider,
          model: validated.model,
          effort: validated.effort,
          configVersion: validated.configVersion,
        }));
        return;
      }
      const roleConfigMatch = url.pathname.match(/^\/api\/roles\/([^/]+)\/config$/);
      if (roleConfigMatch) {
        const targetRoleId = decodePathParam(roleConfigMatch[1], "roleId");
        if ((data.backend ?? data.agentConfig) === CODEX_BACKEND_ID) {
          await ensureCodexCapabilitiesDiscovered(host);
        } else if ((data.backend ?? data.agentConfig) === DSH_BACKEND_ID) {
          await ensureDsh(host).check();
        } else if ((data.backend ?? data.agentConfig) === AGY_BACKEND_ID) {
          await ensureAgyCapabilitiesDiscovered(host);
        }
        let validated: ReturnType<typeof validateRoleBackendConfig>;
        try {
          validated = validateRoleBackendConfig(
            {
              backend: typeof data.backend === "string" ? data.backend : undefined,
              agentConfig: typeof data.agentConfig === "string" ? data.agentConfig : undefined,
              provider: typeof data.provider === "string" || data.provider === null ? data.provider : undefined,
              model: typeof data.model === "string" || data.model === null ? data.model : undefined,
              effort: typeof data.effort === "string" || data.effort === null ? data.effort : undefined,
            },
            hostCapabilities(host),
          );
        } catch (err) {
          json(response, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
        const updated = host.store.updateRoleConfig(targetRoleId, {
          name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : undefined,
          backend: validated.backend,
          provider: validated.provider,
          model: validated.model,
          effort: validated.effort,
        });
        onMemberConfigOrRoleChanged(host.store, targetRoleId, "updated");
        json(response, 200, updated);
        return;
      }
      const directBuildApplyMatch = url.pathname.match(/^\/api\/direct-builds\/([^/]+)\/apply$/);
      if (directBuildApplyMatch) {
        const buildId = decodePathParam(directBuildApplyMatch[1], "directBuildId");
        const body = validateAllowedJsonBody(data, ["workspaceBinding", "viewerRoleId", "confirmed", "reviewDigest"], "采纳快速修改");
        requireReviewOwner(url, body.viewerRoleId);
        if (!bindingsEqual(getWorkspaceBinding(host), body.workspaceBinding)) {
          json(response, 409, { error: "项目已切换，请刷新后重试", code: "WORKSPACE_CHANGED" });
          return;
        }
        if (body.confirmed !== true || typeof body.reviewDigest !== "string" || !body.reviewDigest) {
          throw new CollaborationError("invalid_input", "请确认本次审查版本和采纳范围");
        }
        const updated = await applyDirectBuild(host.store, buildId, body.reviewDigest);
        sseHub.emitStateChanged("direct_build_applied");
        json(response, 200, updated);
        return;
      }
      const directBuildDiscardMatch = url.pathname.match(/^\/api\/direct-builds\/([^/]+)\/discard$/);
      if (directBuildDiscardMatch) {
        const buildId = decodePathParam(directBuildDiscardMatch[1], "directBuildId");
        const updated = await discardDirectBuild(host.store, buildId);
        sseHub.emitStateChanged("direct_build_discarded");
        json(response, 200, updated);
        return;
      }
      if (url.pathname === "/api/messages") {
        const attachments = attachmentBytes(data.attachments);
        const author = String(data.author ?? "");
        const rawRoleId =
          typeof data.roleId === "string" && data.roleId.trim().length > 0
            ? data.roleId.trim()
            : null;
        const requestedMode = data.mode === "build" ? "build" : data.mode === "plan" ? "plan" : undefined;
        const autoDispatch = data.autoDispatch === true;
        const authorLower = author.trim().toLowerCase();
        const isUserAuthor = authorLower === "user" || authorLower === "owner";
        const directStore = host.store;
        const wantsDirect = requestedMode === "build" && isUserAuthor;
        if (wantsDirect && Array.isArray(data.mentions) && data.mentions.length > 1) {
          throw new CollaborationError("invalid_input", "快速修改只能指定一位实施成员");
        }
        // New clients pin the executor they have shown. Older clients can continue
        // to rely on automatic selection, but never bypass the dispatch checks below.
        if (wantsDirect && data.directExecution !== undefined) {
          const expected = validateAllowedJsonBody(data.directExecution, ["roleId", "configVersion"], "快速修改执行人");
          const chosen = selectDirectBuildRole(directStore.listRoles(), Array.isArray(data.mentions) ? data.mentions.map(String) : []);
          if (!chosen || chosen.id !== expected.roleId || chosen.configVersion !== expected.configVersion) {
            throw new CollaborationError("stale_version", "实施成员或配置已变化，请重新核对后再发送");
          }
        }
        const message = postMessage(host.store, {
          workTaskId: data.workTaskId as string | undefined,
          roleId: rawRoleId,
          conversationId:
            typeof data.conversationId === "string" && data.conversationId.trim().length > 0
              ? data.conversationId.trim()
              : undefined,
          author,
          body: String(data.body ?? ""),
          audience: Array.isArray(data.audience) ? data.audience.map(String) : [],
          mentions: data.mentions as string[] | undefined,
          requestId: typeof data.requestId === "string" ? data.requestId : undefined,
          attachments,
        });
        if (wantsDirect) {
          const allRoles = host.store.listRoles();
          const role = selectDirectBuildRole(allRoles, message.mentions);
          if (role && !canReceiveChat(host.store, message.id, role.id)) {
            json(response, 201, { ...message, dispatch: { status: "blocked", code: "SCOPE_MISMATCH",
              reason: "实施成员无法查看这条消息或关联任务，请改选可见成员" } });
            return;
          }
          if (!role) {
            json(response, 201, {
              ...message,
              dispatch: {
                status: "blocked",
                mode: "direct_build",
                code: "NO_CONFIGURED_ROLE",
                reason: "当前没有可用的 AI 成员，请在成员设置中选择模型服务",
              },
            });
            return;
          }
          const effBackend = effectiveRoleBackend(role);
          if (directHistoryBudget(message.body, effBackend === DSH_BACKEND_ID) < 0) {
            json(response, 201, { ...message, dispatch: { status: "blocked", mode: "direct_build",
              code: "PROMPT_TOO_LONG", reason: "快速修改指令过长，无法完整发送。请拆分后重试。" } });
            return;
          }
          const reason = unsupportedReason(role, "direct");
          if (reason) {
            json(response, 201, { ...message, dispatch: { status: "blocked", mode: "direct_build",
              code: "UNSUPPORTED_BACKEND", reason } });
            return;
          }
          await ensureBackendsReadyForIds(host, [effBackend]);
          await ensureCodexCapabilitiesDiscovered(host);
          await ensureAgyCapabilitiesDiscovered(host);
          const capabilities = hostCapabilities(host);
          const cfgCheck = isRoleBackendConfigValid(role, capabilities);
          if (!cfgCheck.valid) {
            json(response, 201, {
              ...message,
              dispatch: {
                status: "blocked",
                mode: "direct_build",
                code: "INVALID_ROLE_CONFIG",
                reason: `role '${role.id}' has invalid backend config: ${cfgCheck.reason ?? "invalid"}`,
              },
            });
            return;
          }
          if (effBackend === CODEX_BACKEND_ID && !deriveCodexStatus(host).executableConfigured) {
            json(response, 201, {
              ...message,
              dispatch: {
                status: "blocked",
                mode: "direct_build",
                code: "BACKEND_UNAVAILABLE",
                reason: `codex-app-server executable is not configured for role '${role.id}'`,
              },
            });
            return;
          }
          if (effBackend === DSH_BACKEND_ID && !ensureDsh(host).getStatus().available) {
            json(response, 201, {
              ...message,
              dispatch: {
                status: "blocked",
                mode: "direct_build",
                code: "BACKEND_UNAVAILABLE",
                reason: `deepseek-harness is unavailable for role '${role.id}'`,
              },
            });
            return;
          }
          if (effBackend === AGY_BACKEND_ID && !deriveAgyStatus(host).available) {
            json(response, 201, {
              ...message,
              dispatch: {
                status: "blocked",
                mode: "direct_build",
                code: "BACKEND_UNAVAILABLE",
                reason: deriveAgyStatus(host).reason ?? `agy is unavailable for role '${role.id}'`,
              },
            });
            return;
          }
          if (effBackend === OPENAI_API_BACKEND_ID || effBackend === DEEPSEEK_API_BACKEND_ID) {
            const cfg = effBackend === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
            if (!resolveModelApiKey(effBackend, cfg ?? undefined)) {
              json(response, 201, {
                ...message,
                dispatch: {
                  status: "blocked",
                  mode: "direct_build",
                  code: "BACKEND_UNAVAILABLE",
                  reason: `missing API key credential for ${effBackend} (role '${role.id}'); 0 outbound requests sent`,
                },
              });
              return;
            }
          }
          // Backend discovery yields to other requests, including project or role changes.
          if (host.store !== directStore || directStore.getRole(role.id)?.configVersion !== role.configVersion) {
            throw new CollaborationError("stale_version", "项目或实施成员配置已变化，请重新核对后再发送");
          }
          const build = await startDirectBuild({
            store: directStore,
            queue: ensureQueue(host),
            codexBackend: ensureCodex(host),
            capabilities,
            message,
            role,
            onStateChanged: (reason) => sseHub.emitStateChanged(reason),
          });
          json(response, 201, {
            ...message,
            dispatch: {
              status: "dispatched",
              mode: "direct_build",
              directBuildId: build.id,
              roleId: role.id,
              candidateId: build.candidateId,
            },
          });
          return;
        }
        if (authorLower === "user" && message.mentions.length > 0) {
          const dispatch = await dispatchChatMentions(host, message);
          json(response, 201, { ...message, dispatch });
          return;
        }
        if (autoDispatch && isUserAuthor && message.mentions.length === 0) {
          const allRoles = host.store.listRoles();
          const defaultRole =
            allRoles.find((r) => r.kind === "discussion" && effectiveRoleBackend(r) !== "none") ??
            allRoles.find((r) => effectiveRoleBackend(r) !== "none") ??
            null;
          if (!defaultRole) {
            json(response, 201, {
              ...message,
              dispatch: {
                status: "blocked",
                code: "NO_CONFIGURED_ROLE",
                reason: "当前没有已配置的 AI 成员，请先在设置中配置成员后端",
              },
            });
            return;
          }
          const dispatch = await dispatchChatMentions(host, {
            ...message,
            mentions: [defaultRole.id],
          });
          json(response, 201, { ...message, dispatch });
          return;
        }
        json(response, 201, message);
        return;
      }
      if (url.pathname === "/api/tasks") {
        const dependsOnTaskIds =
          data.dependsOnTaskIds === undefined
            ? undefined
            : Array.isArray(data.dependsOnTaskIds)
              ? (data.dependsOnTaskIds as string[])
              : (() => {
                  throw new WorkspaceError("INVALID_INPUT", "dependsOnTaskIds must be an array of task IDs");
                })();
        json(
          response,
          201,
          draftTask(
            host.store,
            String(data.title ?? ""),
            typeof data.requestId === "string" ? data.requestId : undefined,
            dependsOnTaskIds,
          ),
        );
        return;
      }
      if (url.pathname === "/api/rounds") {
        json(response, 201, draftRound(host.store, String(data.taskId ?? ""), String(data.title ?? ""),
          typeof data.requestId === "string" ? data.requestId : undefined));
        return;
      }
      if (url.pathname === "/api/runs") {
      const runtime = ensureRuns(host);
      const runner = runtime.runner;
      const runRequest = parseRunRequest(data);
      const run = runtime.runs.create(runRequest);
      const started = run.state === "created" && runner ? runner.start(run) : run;
      json(response, 201, started);
      return;
    }
      const cancelMatch = url.pathname.match(/^\/api\/runs\/([0-9a-f-]{36})\/cancel$/);
      if (cancelMatch) {
        const runtime = ensureRuns(host);
        const run = runtime.runs.get(cancelMatch[1]);
        if (["succeeded", "failed", "cancelled", "timed_out"].includes(run.state)) {
          json(response, 200, run); return;
        }
        if (!runtime.runner || !runtime.runner.cancel(run.id)) {
          json(response, 409, { error: "run is not owned by this service instance" }); return;
        }
        json(response, 200, { ...run, state: "cancelled" });
        return;
      }
      json(response, 404, { error: "not found" });
    } catch (error) {
      sendDomainError(response, error);
    } finally {
      if (bindingRequest === request) bindingRequest = undefined;
      if (projectWrite) pendingProjectWrites--;
      if (switching) changingProject--;
    }
  };
  const server = createWorkspaceServer(requestListener);
  serverSseHubMap.set(server, sseHub);
  serverRemoteRuntimeMap.set(server, remoteRuntime);
  server.on("close", () => {
    host.queue?.stopAutomaticChats();
    host.delegations?.close();
    sseHub.close();
    host.supervisor?.close();
    void remoteRuntime.closeTailscaleListener().catch(() => undefined);
  });
  return server;
}

export function startServer(host: WorkspaceHost | WorkspaceStore, options: ServerOptions) {
  const effective: WorkspaceHost = host instanceof WorkspaceStore ? { store: host } : host;
  const server = createApp(effective, options);
  return new Promise<{
    url: string;
    close: () => Promise<void>;
    emitStateChanged: (reason: string) => void;
    autoEnableTailscaleIfPersisted: () => Promise<void>;
  }>((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const origin = `http://127.0.0.1:${address.port}`;
      const remoteRuntime = serverRemoteRuntimeMap.get(server);
      if (remoteRuntime) {
        remoteRuntime.primaryOrigin = origin;
        remoteRuntime.trustedOrigins.add(origin);
      }
      resolveServer({
        url: origin,
        emitStateChanged: (reason: string) => {
          serverSseHubMap.get(server)?.emitStateChanged(reason);
        },
        autoEnableTailscaleIfPersisted: async () => {
          const runtime = serverRemoteRuntimeMap.get(server);
          if (!runtime || !runtime.remoteStore.getConfig().enabled) return;
          try {
            await runtime.enableTailscale();
          } catch {
            // Silently skip when Tailscale is not running or cannot bind
          }
        },
        close: async () => {
          effective.queue?.stopAutomaticChats();
          effective.delegations?.close();
          serverSseHubMap.get(server)?.close();
          effective.supervisor?.close();
          await serverRemoteRuntimeMap.get(server)?.closeTailscaleListener();
          await effective.developmentLoop?.close();
          effective.developmentLoop = undefined;
          await effective.orchestrator?.close();
          effective.orchestrator = undefined;
          await effective.queue?.close();
          await server.stopListening();
        },
      });
    });
  });
}
