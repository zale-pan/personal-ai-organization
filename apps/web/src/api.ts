import type { CandidateDiffPreviewData } from "./components/DevelopmentRound.tsx";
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
    keepalive: true,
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

export async function fetchState(token: string, role = "owner"): Promise<State> {
  const query = role === "owner" ? "" : `?roleId=${encodeURIComponent(role)}`;
  const response = await fetch(`/api/state${query}`, { headers: authHeaders(token) });
  const payload = (await response.json()) as State & { error?: string };
  if (!response.ok) {
    throw new Error(payload.error ?? "加载失败");
  }
  return payload;
}

export async function fetchContextDeliveries(
  token: string,
  role: string,
  workspaceBinding?: WorkspaceBinding | null,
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
): Promise<MemberRuntimeSnapshotSummary | null> {
  const params = new URLSearchParams();
  if (workspaceBinding) {
    params.set("workspaceBinding", JSON.stringify(workspaceBinding));
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  try {
    const response = await fetch(`/api/collaboration/members/runtime${qs}`, {
      headers: authHeaders(token),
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
): Promise<Blob | null> {
  const query = viewer === "owner" ? "" : `?roleId=${encodeURIComponent(viewer)}`;
  const response = await fetch(`/api/objects/${sha256}${query}`, {
    headers: authHeaders(token),
  });
  if (!response.ok) return null;
  return await response.blob();
}

export function createApiClient(getToken: () => string) {
  return {
    postJson: <T = unknown>(path: string, payload: unknown) => postJson<T>(getToken(), path, payload),
    fetchState: (role = "owner", activeToken = getToken()) => fetchState(activeToken, role),
    fetchContextDeliveries: (
      role: string,
      workspaceBinding?: WorkspaceBinding | null,
      activeToken = getToken(),
    ) => fetchContextDeliveries(activeToken, role, workspaceBinding),
    fetchMemberRuntime: (workspaceBinding?: WorkspaceBinding | null, activeToken = getToken()) =>
      fetchMemberRuntime(activeToken, workspaceBinding),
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
    fetchAttachmentBlob: (sha256: string, viewer: string) => fetchAttachmentBlob(getToken(), sha256, viewer),
  };
}
