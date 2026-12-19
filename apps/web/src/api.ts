import type { CandidateDiffPreviewData } from "./components/DevelopmentRound.tsx";
import type { HandoffSubmitPayload } from "./components/HandoffDialog.tsx";
import type {
  AgentApprovalSummary,
  AgentSessionSummary,
  BackendCapabilityItem,
  BackendProbeResultItem,
  CodexStatusSummary,
  MemberRuntimeSnapshotSummary,
  QueueJob,
  SpaceSnapshot,
} from "./components/GroupSettings.tsx";
import type {
  BackendProbeTarget,
  ContextDeliveryProjectionItem,
  ConversationHandoffItem,
  ConversationItem,
  Message,
  ModelApiBackendId,
  Run,
  RunLogChunk,
  ServerCredentialStatus,
  State,
  WorkspaceBinding,
} from "./types.ts";

export interface ApiError extends Error {
  code?: string;
  status?: number;
}

function authHeaders(token: string, jsonContent = false): Record<string, string> {
  return jsonContent
    ? { "content-type": "application/json", "x-pa-token": token }
    : { "x-pa-token": token };
}

export async function postJson<T = unknown>(
  token: string,
  path: string,
  payload: unknown,
): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    keepalive: false,
    headers: authHeaders(token, true),
    body: JSON.stringify(payload),
  });
  const parsed = (await response.json()) as { error?: string; code?: string };
  if (!response.ok) {
    const err = new Error(parsed.error ?? "请求失败") as ApiError;
    err.code = parsed.code;
    err.status = response.status;
    throw err;
  }
  return parsed as unknown as T;
}

export const MESSAGE_PAGE_SIZE = 50;

export async function fetchState(
  token: string,
  role = "owner",
  conversationId?: string,
  signal?: AbortSignal,
): Promise<State> {
  const params = new URLSearchParams();
  if (role !== "owner") params.set("roleId", role);
  params.set("messages", "active");
  params.set("limit", String(MESSAGE_PAGE_SIZE));
  if (conversationId) params.set("conversationId", conversationId);
  const query = params.toString() ? `?${params.toString()}` : "";
  const response = await fetch(`/api/state${query}`, { headers: authHeaders(token), signal });
  const payload = (await response.json()) as State & { error?: string };
  if (!response.ok) {
    throw new Error(payload.error ?? "加载失败");
  }
  return payload;
}

type CreateConversationInput = { title?: string; mode?: "plan" | "build"; workspaceBinding: WorkspaceBinding };

export async function createConversation(
  token: string,
  input: CreateConversationInput,
): Promise<{ conversation: ConversationItem }> {
  return postJson<{ conversation: ConversationItem }>(token, "/api/conversations", input);
}

export async function updateConversation(
  token: string,
  id: string,
  input: { title?: string; mode?: "plan" | "build"; workspaceBinding?: WorkspaceBinding },
): Promise<{ conversation: ConversationItem }> {
  const response = await fetch(`/api/conversations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: authHeaders(token, true),
    body: JSON.stringify(input),
  });
  const parsed = (await response.json().catch(() => ({}))) as {
    conversation?: ConversationItem;
    error?: string;
    code?: string;
  };
  if (!response.ok || !parsed.conversation) {
    const err = new Error(parsed.error ?? "更新对话失败") as ApiError;
    err.code = parsed.code;
    err.status = response.status;
    throw err;
  }
  return { conversation: parsed.conversation };
}

export async function renameConversation(
  token: string,
  id: string,
  title: string,
  workspaceBinding?: WorkspaceBinding,
): Promise<{ conversation: ConversationItem }> {
  return updateConversation(token, id, { title, workspaceBinding });
}

export async function deleteConversation(
  token: string,
  id: string,
  workspaceBinding?: WorkspaceBinding,
): Promise<{ deleted: boolean; conversationId: string; fallbackConversationId: string }> {
  const response = await fetch(`/api/conversations/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: authHeaders(token, !!workspaceBinding),
    ...(workspaceBinding ? { body: JSON.stringify({ workspaceBinding }) } : {}),
  });
  const parsed = (await response.json().catch(() => ({}))) as {
    deleted?: boolean;
    conversationId?: string;
    fallbackConversationId?: string;
    error?: string;
    code?: string;
  };
  if (!response.ok) {
    const err = new Error(parsed.error ?? "删除对话失败") as ApiError;
    err.code = parsed.code;
    err.status = response.status;
    throw err;
  }
  return {
    deleted: Boolean(parsed.deleted),
    conversationId: parsed.conversationId ?? id,
    fallbackConversationId: parsed.fallbackConversationId ?? "default",
  };
}

export async function handoffConversation(
  token: string,
  fromId: string,
  payload: HandoffSubmitPayload & { workspaceBinding?: WorkspaceBinding | null },
): Promise<{
  handoff: ConversationHandoffItem;
  targetConversation: ConversationItem;
  message: Message;
}> {
  return postJson<{
    handoff: ConversationHandoffItem;
    targetConversation: ConversationItem;
    message: Message;
  }>(token, `/api/conversations/${encodeURIComponent(fromId)}/handoff`, payload);
}

export async function fetchContextDeliveries(
  token: string,
  role: string,
  workspaceBinding?: WorkspaceBinding | null,
  signal?: AbortSignal,
): Promise<{ available?: boolean; items?: ContextDeliveryProjectionItem[] } | null> {
  const params = new URLSearchParams();
  if (role !== "owner") params.set("roleId", role);
  if (workspaceBinding) {
    params.set("workspaceBinding", JSON.stringify(workspaceBinding));
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  try {
    const response = await fetch(`/api/collaboration/context-deliveries${qs}`, {
      headers: authHeaders(token),
      signal,
    });
    return response.ok
      ? ((await response.json()) as { available?: boolean; items?: ContextDeliveryProjectionItem[] })
      : null;
  } catch {
    return null;
  }
}

export async function fetchMemberRuntime(
  token: string,
  workspaceBinding?: WorkspaceBinding | null,
  signal?: AbortSignal,
): Promise<MemberRuntimeSnapshotSummary | null> {
  const params = new URLSearchParams();
  if (workspaceBinding) {
    params.set("workspaceBinding", JSON.stringify(workspaceBinding));
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  try {
    const response = await fetch(`/api/collaboration/members/runtime${qs}`, {
      headers: authHeaders(token),
      signal,
    });
    return response.ok ? ((await response.json()) as MemberRuntimeSnapshotSummary) : null;
  } catch {
    return null;
  }
}

export async function fetchQueue(token: string): Promise<{
  queue: QueueJob[];
  agentApprovals?: AgentApprovalSummary[];
  agentSessions?: AgentSessionSummary[];
  codexStatus?: CodexStatusSummary;
} | null> {
  const [queueRes, approvalsRes, sessionsRes, codexRes] = await Promise.all([
    fetch("/api/queue", { headers: authHeaders(token) }),
    fetch("/api/agent-approvals", { headers: authHeaders(token) }),
    fetch("/api/agent-sessions", { headers: authHeaders(token) }),
    fetch("/api/providers/codex", { headers: authHeaders(token) }),
  ]);
  if (!queueRes.ok) return null;
  const queue = (await queueRes.json()) as QueueJob[];
  const agentApprovals = approvalsRes.ok ? ((await approvalsRes.json()) as AgentApprovalSummary[]) : undefined;
  const agentSessions = sessionsRes.ok ? ((await sessionsRes.json()) as AgentSessionSummary[]) : undefined;
  const codexStatus = codexRes.ok ? ((await codexRes.json()) as CodexStatusSummary) : undefined;
  return { queue, agentApprovals, agentSessions, codexStatus };
}

export async function fetchBackendCapabilities(token: string): Promise<BackendCapabilityItem[] | null> {
  try {
    const response = await fetch("/api/backends/capabilities", { headers: authHeaders(token) });
    if (!response.ok) return null;
    const payload = (await response.json()) as { backends?: BackendCapabilityItem[] };
    return payload.backends ?? null;
  } catch {
    return null;
  }
}

export async function fetchBackendCredentials(
  token: string,
): Promise<Record<ModelApiBackendId, ServerCredentialStatus> | null> {
  try {
    const response = await fetch("/api/backends/credentials", { headers: authHeaders(token) });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      credentials?: Record<ModelApiBackendId, ServerCredentialStatus>;
    };
    return payload.credentials ?? null;
  } catch {
    return null;
  }
}

export async function saveBackendCredential(
  token: string,
  input: { backend: ModelApiBackendId; apiKey?: string; baseUrl?: string | null },
): Promise<{ ok: boolean; status: number; error?: string; backends?: BackendCapabilityItem[] }> {
  const response = await fetch("/api/backends/credentials", {
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify(input),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    error?: string;
    backends?: BackendCapabilityItem[];
  };
  return { ok: response.ok, status: response.status, error: payload.error, backends: payload.backends };
}

export async function deleteRole(
  token: string,
  roleId: string,
): Promise<{ deleted: boolean; roleId: string }> {
  const response = await fetch(`/api/roles/${encodeURIComponent(roleId)}`, {
    method: "DELETE",
    headers: authHeaders(token),
  });
  const parsed = (await response.json().catch(() => ({}))) as {
    deleted?: boolean;
    roleId?: string;
    error?: string;
    code?: string;
  };
  if (!response.ok) {
    const err = new Error(parsed.error ?? "删除成员失败") as ApiError;
    err.code = parsed.code;
    err.status = response.status;
    throw err;
  }
  return { deleted: Boolean(parsed.deleted), roleId: parsed.roleId ?? roleId };
}

export async function clearBackendCredential(
  token: string,
  backend: ModelApiBackendId,
): Promise<{ ok: boolean; status: number; error?: string; backends?: BackendCapabilityItem[] }> {
  const response = await fetch(`/api/backends/credentials/${encodeURIComponent(backend)}`, {
    method: "DELETE",
    headers: authHeaders(token),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    error?: string;
    backends?: BackendCapabilityItem[];
  };
  return { ok: response.ok, status: response.status, error: payload.error, backends: payload.backends };
}

export async function probeBackend(
  token: string,
  backend: BackendProbeTarget = "all",
): Promise<{
  ok: boolean;
  status: number;
  error?: string;
  results?: Record<string, BackendProbeResultItem>;
  backends?: BackendCapabilityItem[];
}> {
  const response = await fetch("/api/backends/probe", {
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify({ backend }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    error?: string;
    results?: Record<string, BackendProbeResultItem>;
    backends?: BackendCapabilityItem[];
  };
  return {
    ok: response.ok,
    status: response.status,
    error: payload.error,
    results: payload.results,
    backends: payload.backends,
  };
}

export async function fetchRuns(token: string): Promise<Run[]> {
  const response = await fetch("/api/runs", { headers: authHeaders(token) });
  if (!response.ok) throw new Error("Run 列表读取失败");
  return (await response.json()) as Run[];
}

export async function fetchRunLogs(token: string, runId: string, offset: number): Promise<RunLogChunk> {
  const response = await fetch(
    `/api/runs/${encodeURIComponent(runId)}/logs?stream=stdout&offset=${offset}`,
    { headers: authHeaders(token) },
  );
  if (!response.ok) throw new Error("日志读取失败");
  return (await response.json()) as RunLogChunk;
}

export async function fetchCandidateDiff(
  token: string,
  candidateId: string,
): Promise<CandidateDiffPreviewData> {
  const response = await fetch(`/api/candidates/${encodeURIComponent(candidateId)}/diff`, {
    headers: authHeaders(token),
  });
  const parsed = (await response.json()) as CandidateDiffPreviewData & { error?: string };
  if (!response.ok) {
    throw new Error(parsed.error ?? "候选改动预览加载失败");
  }
  return parsed;
}

export async function fetchRoundSummaryRaw(
  token: string,
  roundId: string,
  viewer: string,
): Promise<{
  ok: boolean;
  status: number;
  body: {
    locator?: { roundId: string; version: number; result: string };
    markdown?: string;
    error?: string;
  };
}> {
  const query = viewer === "owner" ? "" : `?roleId=${encodeURIComponent(viewer)}`;
  const response = await fetch(`/api/rounds/${encodeURIComponent(roundId)}/summary${query}`, {
    headers: authHeaders(token),
  });
  const body = (await response.json()) as {
    locator?: { roundId: string; version: number; result: string };
    markdown?: string;
    error?: string;
  };
  return { ok: response.ok, status: response.status, body };
}

export async function fetchSpaceManage(token: string): Promise<{
  ok: boolean;
  payload: SpaceSnapshot & { error?: string; workspaceBinding?: WorkspaceBinding | null };
}> {
  const response = await fetch("/api/storage/manage", {
    headers: authHeaders(token),
  });
  const payload = (await response.json()) as SpaceSnapshot & {
    error?: string;
    workspaceBinding?: WorkspaceBinding | null;
  };
  return { ok: response.ok, payload };
}

export async function fetchAttachmentBlob(
  token: string,
  sha256: string,
  viewer: string,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<Blob | null> {
  const query = viewer === "owner" ? "" : `?roleId=${encodeURIComponent(viewer)}`;
  const response = await fetch(`/api/objects/${sha256}${query}`, {
    headers: authHeaders(token), signal, cache: "no-store",
  });
  if (response.status === 403) throw new Error("当前视角无权查看此附件");
  if (response.status === 404 || response.status === 410) throw new Error("附件已丢失或过期");
  if (!response.ok) return null;
  if (maxBytes !== undefined && Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new RangeError();
  }
  return await response.blob();
}

export interface TailscaleStatusView {
  installed: boolean;
  running: boolean;
  backendState: string | null;
  selfIp: string | null;
  dnsName: string | null;
  reason?: string;
}

export interface RemoteTailscaleState {
  tailscale: TailscaleStatusView;
  enabled: boolean;
  remoteUrl: string | null;
  magicDnsUrl: string | null;
  port?: number;
  pairedDeviceCount?: number;
}

export type TailscaleRemoteState = RemoteTailscaleState;

export interface PairingTicket {
  code: string;
  expiresAt: number;
  pairUrl: string;
}

export type SupervisorChannelType = "ntfy" | "feishu" | "wecom" | "webhook";
export type SupervisorAiBackend = "deepseek-api" | "openai-api";

export interface SupervisorDeliveryItem {
  id: string;
  eventKind: "approval_required" | "run_failed" | "round_verified" | "test";
  title: string;
  summary: string;
  priority: "urgent" | "normal" | "low";
  aiTriaged: boolean;
  suppressed: boolean;
  delivered: boolean;
  channelType: SupervisorChannelType;
  error?: string;
  timestamp: string;
}

export interface SupervisorSnapshotView {
  config: {
    enabled: boolean;
    triggers: {
      approvalRequired: boolean;
      runFailed: boolean;
      roundVerified: boolean;
    };
    aiTriage: {
      enabled: boolean;
      backend: SupervisorAiBackend;
      apiKeyConfigured: boolean;
      maskedApiKey: string | null;
      baseUrl: string | null;
      model: string | null;
      maxDailyCalls: number;
    };
    cooldownSeconds: number;
    channel: {
      type: SupervisorChannelType;
      url: string;
      tokenConfigured: boolean;
      maskedToken: string | null;
    };
  };
  stats: {
    dailyAiCalls: number;
    lastCheckedAt: string | null;
  };
  recentDeliveries: SupervisorDeliveryItem[];
}

export interface SupervisorConfigPatch {
  enabled?: boolean;
  triggers?: {
    approvalRequired?: boolean;
    runFailed?: boolean;
    roundVerified?: boolean;
  };
  aiTriage?: {
    enabled?: boolean;
    backend?: SupervisorAiBackend;
    apiKey?: string | null;
    baseUrl?: string | null;
    model?: string | null;
    maxDailyCalls?: number;
  };
  cooldownSeconds?: number;
  channel?: {
    type?: SupervisorChannelType;
    url?: string;
    token?: string | null;
  };
}

export async function fetchTailscaleRemote(token: string): Promise<RemoteTailscaleState> {
  const response = await fetch("/api/remote/tailscale", { headers: authHeaders(token) });
  const parsed = (await response.json()) as RemoteTailscaleState & { error?: string };
  if (!response.ok) {
    throw new Error(parsed.error ?? "获取远程状态失败");
  }
  return parsed;
}

export async function enableTailscaleRemote(token: string, port?: number): Promise<RemoteTailscaleState> {
  return postJson<RemoteTailscaleState>(token, "/api/remote/tailscale/enable", port !== undefined ? { port } : {});
}

export async function disableTailscaleRemote(
  token: string,
): Promise<{ enabled: boolean; remoteUrl: string | null }> {
  return postJson<{ enabled: boolean; remoteUrl: string | null }>(token, "/api/remote/tailscale/disable", {});
}

export async function createRemotePairLink(token: string): Promise<PairingTicket> {
  return postJson<PairingTicket>(token, "/api/remote/pair", {});
}

export async function revokeRemoteDevices(
  token: string,
): Promise<{ revokedCount: number; pairedDeviceCount: number }> {
  return postJson<{ revokedCount: number; pairedDeviceCount: number }>(
    token,
    "/api/remote/devices/revoke",
    {},
  );
}

export async function fetchSupervisorState(token: string): Promise<SupervisorSnapshotView> {
  const response = await fetch("/api/supervisor", { headers: authHeaders(token) });
  const parsed = (await response.json()) as SupervisorSnapshotView & { error?: string };
  if (!response.ok) {
    throw new Error(parsed.error ?? "获取值守状态失败");
  }
  return parsed;
}

export async function saveSupervisorConfig(
  token: string,
  patch: SupervisorConfigPatch,
): Promise<SupervisorSnapshotView> {
  return postJson<SupervisorSnapshotView>(token, "/api/supervisor/config", patch);
}

export async function sendSupervisorTestNotify(
  token: string,
): Promise<{ ok: boolean; delivered: boolean; error?: string }> {
  return postJson<{ ok: boolean; delivered: boolean; error?: string }>(
    token,
    "/api/supervisor/test-notify",
    {},
  );
}

export function createApiClient(getToken: () => string) {
  return {
    fetchJson: async <T>(path: string, signal?: AbortSignal): Promise<T> => {
      const response = await fetch(path, { headers: authHeaders(getToken()), signal });
      const body = await response.json();
      if (!response.ok) throw Object.assign(new Error(body.error ?? "请求失败"), { status: response.status, code: body.code });
      return body as T;
    },
    postJson: <T = unknown>(path: string, payload: unknown) => postJson<T>(getToken(), path, payload),
    fetchState: (role = "owner", activeToken = getToken(), conversationId?: string, signal?: AbortSignal) =>
      fetchState(activeToken, role, conversationId, signal),
    createConversation: (input: CreateConversationInput) =>
      createConversation(getToken(), input),
    updateConversation: (id: string, input: { title?: string; mode?: "plan" | "build"; workspaceBinding: WorkspaceBinding }) =>
      updateConversation(getToken(), id, input),
    renameConversation: (id: string, title: string, binding: WorkspaceBinding) => renameConversation(getToken(), id, title, binding),
    deleteConversation: (id: string, binding: WorkspaceBinding) => deleteConversation(getToken(), id, binding),
    handoffConversation: (
      fromId: string,
      payload: HandoffSubmitPayload & { workspaceBinding?: WorkspaceBinding | null },
    ) => handoffConversation(getToken(), fromId, payload),
    fetchContextDeliveries: (
      role: string,
      workspaceBinding?: WorkspaceBinding | null,
      activeToken = getToken(),
      signal?: AbortSignal,
    ) => fetchContextDeliveries(activeToken, role, workspaceBinding, signal),
    fetchMemberRuntime: (workspaceBinding?: WorkspaceBinding | null, activeToken = getToken(), signal?: AbortSignal) =>
      fetchMemberRuntime(activeToken, workspaceBinding, signal),
    fetchQueue: (activeToken = getToken()) => fetchQueue(activeToken),
    fetchBackendCapabilities: (activeToken = getToken()) => fetchBackendCapabilities(activeToken),
    fetchBackendCredentials: (activeToken = getToken()) => fetchBackendCredentials(activeToken),
    saveBackendCredential: (input: {
      backend: ModelApiBackendId;
      apiKey?: string;
      baseUrl?: string | null;
    }) => saveBackendCredential(getToken(), input),
    clearBackendCredential: (backend: ModelApiBackendId) => clearBackendCredential(getToken(), backend),
    deleteRole: (roleId: string) => deleteRole(getToken(), roleId),
    probeBackend: (backend: BackendProbeTarget = "all") => probeBackend(getToken(), backend),
    fetchRuns: (activeToken = getToken()) => fetchRuns(activeToken),
    fetchRunLogs: (runId: string, offset: number, activeToken = getToken()) =>
      fetchRunLogs(activeToken, runId, offset),
    fetchCandidateDiff: (candidateId: string) => fetchCandidateDiff(getToken(), candidateId),
    fetchRoundSummaryRaw: (roundId: string, viewer: string) =>
      fetchRoundSummaryRaw(getToken(), roundId, viewer),
    fetchSpaceManage: () => fetchSpaceManage(getToken()),
    fetchAttachmentBlob: (sha256: string, viewer: string, signal?: AbortSignal, maxBytes?: number) =>
      fetchAttachmentBlob(getToken(), sha256, viewer, signal, maxBytes),
    fetchTailscaleRemote: () => fetchTailscaleRemote(getToken()),
    enableTailscaleRemote: (port?: number) => enableTailscaleRemote(getToken(), port),
    disableTailscaleRemote: () => disableTailscaleRemote(getToken()),
    createRemotePairLink: () => createRemotePairLink(getToken()),
    revokeRemoteDevices: () => revokeRemoteDevices(getToken()),
    fetchSupervisorState: () => fetchSupervisorState(getToken()),
    saveSupervisorConfig: (patch: SupervisorConfigPatch) => saveSupervisorConfig(getToken(), patch),
    sendSupervisorTestNotify: () => sendSupervisorTestNotify(getToken()),
  };
}
