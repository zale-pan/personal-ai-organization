import { useCallback, useEffect, useRef, useState } from "react";
import { ChatComposer, type ComposerMessage } from "./components/ChatComposer.tsx";
import {
  GroupSettings,
  providerStatusLabel,
  resolveSpaceRecoveryState,
  type AgentApprovalSummary,
  type AgentRequestSummary,
  type AgentSessionSummary,
  type BackupRestoreLocator,
  type CandidateSummary,
  type CodexStatusSummary,
  type PersistedSpaceOperation,
  type QueueJob,
  type SpaceExecutionResult,
  type SpacePlan,
  type SpaceSnapshot,
} from "./components/GroupSettings.tsx";

interface Role { id: string; name: string; kind: string; agentConfig: string; providerStatus: string }
interface Attachment { name: string; mime: string; sha256: string }
interface MessageSourceRef { sessionId?: string; turnId?: string; itemId?: string; attempt?: number }
interface Message { id: string; author: string; body: string; roleId: string; attachments: Attachment[]; source?: MessageSourceRef | null }
interface Task { id: string; title: string; state: string; synthetic: boolean }
interface Graph { nodes: Array<{ id: string; label: string; kind: string }>; edges: Array<{ from: string; to: string }> }
interface Run {
  id: string;
  taskId: string;
  roundId: string;
  state: string;
  backend: string;
  exitCode: number | null;
  endReason: string | null;
  createdAt: string;
  materialsCleaned?: true;
  cleanupNote?: string;
}
interface WorkspaceBinding {
  epoch: number;
  instanceId: string;
  projectId: string;
  root: string;
  workspaceMode: "read-write" | "restored-read-only";
}
interface RestoreInfoSummary {
  restoreId: string;
  backupId: string;
  backupManifestHash: string;
  operationId: string;
  sourceRoot: string;
  targetRoot: string;
  completedAt: string;
}
interface State {
  bound: boolean;
  workspace?: { projectId: string; name: string; dataPath: string };
  workspaceMode?: "read-write" | "restored-read-only" | null;
  restoreId?: string | null;
  restoreInfo?: RestoreInfoSummary | null;
  workspaceBinding?: WorkspaceBinding | null;
  roles?: Role[]; messages?: Message[]; tasks?: Task[]; graph?: Graph; runs?: Run[];
  candidates?: CandidateSummary[];
  codexStatus?: CodexStatusSummary | null;
  agentRequests?: AgentRequestSummary[];
  agentSessions?: AgentSessionSummary[];
  agentApprovals?: AgentApprovalSummary[];
  queue?: QueueJob[];
  queueAcknowledgedIds?: string[];
  spaceOperations?: PersistedSpaceOperation[];
}

const tokenKey = "pa_token";
const locatorKey = "pa_backup_restore_locator";

function makeOpId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 12)}`;
}

function loadInitialLocator(): BackupRestoreLocator {
  const defaults: BackupRestoreLocator = {
    originalRoot: "",
    backupIncludePaths: "",
    backupDestination: "",
    backupOperationId: makeOpId("bk"),
    completedBackupOperationId: "",
    backupPath: "",
    backupManifestHash: "",
    restoreTarget: "",
    restoreOperationId: makeOpId("rst"),
    lastRestoredTarget: "",
  };
  try {
    const raw = localStorage.getItem(locatorKey);
    if (!raw) {
      localStorage.setItem(locatorKey, JSON.stringify(defaults));
      return defaults;
    }
    const parsed = JSON.parse(raw) as Partial<BackupRestoreLocator>;
    const merged: BackupRestoreLocator = {
      ...defaults,
      originalRoot: typeof parsed.originalRoot === "string" ? parsed.originalRoot : "",
      backupIncludePaths: typeof parsed.backupIncludePaths === "string" ? parsed.backupIncludePaths : "",
      backupDestination: typeof parsed.backupDestination === "string" ? parsed.backupDestination : "",
      backupOperationId: typeof parsed.backupOperationId === "string" && parsed.backupOperationId ? parsed.backupOperationId : defaults.backupOperationId,
      completedBackupOperationId: typeof parsed.completedBackupOperationId === "string" ? parsed.completedBackupOperationId : "",
      backupPath: typeof parsed.backupPath === "string" ? parsed.backupPath : "",
      backupManifestHash: typeof parsed.backupManifestHash === "string" ? parsed.backupManifestHash : "",
      restoreTarget: typeof parsed.restoreTarget === "string" ? parsed.restoreTarget : "",
      restoreOperationId: typeof parsed.restoreOperationId === "string" && parsed.restoreOperationId ? parsed.restoreOperationId : defaults.restoreOperationId,
      lastRestoredTarget: typeof parsed.lastRestoredTarget === "string" ? parsed.lastRestoredTarget : "",
    };
    localStorage.setItem(locatorKey, JSON.stringify(merged));
    return merged;
  } catch {
    return defaults;
  }
}

function bindingKey(binding?: WorkspaceBinding | null): string {
  if (!binding) return "";
  return `${binding.epoch}:${binding.instanceId}:${binding.projectId}:${binding.workspaceMode}`;
}

export function App() {
  const [token, setToken] = useState(() => localStorage.getItem(tokenKey) ?? "");
  const [tokenInput, setTokenInput] = useState(token);
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState("");
  const [settings, setSettings] = useState(false);
  const [viewer, setViewer] = useState("owner");
  const [projectPath, setProjectPath] = useState("");
  const [projectName, setProjectName] = useState("我的个人项目");
  const [sending, setSending] = useState(false);
  const [selectedRun, setSelectedRun] = useState("");
  const [runLogs, setRunLogs] = useState("");
  const [roundTask, setRoundTask] = useState("");
  const [runTask, setRunTask] = useState("");
  const [runRound, setRunRound] = useState("");
  const [ack, setAck] = useState("");
  const [queueTask, setQueueTask] = useState("");
  const [queueRound, setQueueRound] = useState("");
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueStatus, setQueueStatus] = useState("");
  const [codexBusy, setCodexBusy] = useState(false);
  const [codexStatusMessage, setCodexStatusMessage] = useState("");
  const [locator, setLocator] = useState<BackupRestoreLocator>(() => loadInitialLocator());
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupStatus, setBackupStatus] = useState("");
  const [restoreStatus, setRestoreStatus] = useState("");
  const [spaceSnapshot, setSpaceSnapshot] = useState<SpaceSnapshot | null>(null);
  const [spaceSelectedIds, setSpaceSelectedIds] = useState<string[]>([]);
  const [spacePlan, setSpacePlan] = useState<SpacePlan | null>(null);
  const [spaceResult, setSpaceResult] = useState<SpaceExecutionResult | null>(null);
  const [spaceStatus, setSpaceStatus] = useState("");
  const [spaceBusy, setSpaceBusy] = useState(false);
  const [selectedRecoveryOpId, setSelectedRecoveryOpId] = useState("");
  const loadSeq = useRef(0);
  const viewerRef = useRef("owner");
  const selectedRef = useRef("");
  const runSeq = useRef(0);
  const runInFlight = useRef(false);
  const spaceSeq = useRef(0);
  const queueSeq = useRef(0);
  const bindingRef = useRef<WorkspaceBinding | null>(null);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);

  const updateLocator = useCallback((patch: Partial<BackupRestoreLocator>) => {
    setLocator((previous) => {
      const next = { ...previous, ...patch };
      try { localStorage.setItem(locatorKey, JSON.stringify(next)); } catch { /* ignore storage errors */ }
      return next;
    });
  }, []);

  const load = async (activeToken = token, role = viewerRef.current) => {
    if (role !== viewerRef.current) return;
    const seq = ++loadSeq.current;
    try {
      const query = role === "owner" ? "" : `?roleId=${encodeURIComponent(role)}`;
      const response = await fetch(`/api/state${query}`, { headers: { "x-pa-token": activeToken } });
      const payload = await response.json() as State & { error?: string };
      if (seq !== loadSeq.current || viewerRef.current !== role) return;
      if (!response.ok) throw new Error(payload.error ?? "加载失败");
      const prevKey = bindingKey(bindingRef.current);
      const nextKey = bindingKey(payload.workspaceBinding ?? null);
      bindingRef.current = payload.workspaceBinding ?? null;
      if (prevKey !== nextKey) {
        spaceSeq.current += 1;
        queueSeq.current += 1;
        setSpaceSnapshot(null);
        setSpaceSelectedIds([]);
        setSpacePlan(null);
        setSpaceResult(null);
        setSpaceStatus("");
        setSelectedRecoveryOpId("");
        setSpaceBusy(false);
        setQueueTask("");
        setQueueRound("");
        setQueueStatus("");
        setQueueBusy(false);
        setCodexStatusMessage("");
        setCodexBusy(false);
      }
      setState(payload);
      if (payload.bound) {
        if (payload.workspaceMode === "read-write" && payload.workspaceBinding?.root) {
          updateLocator({ originalRoot: payload.workspaceBinding.root });
        } else if (payload.workspaceMode === "restored-read-only" && payload.restoreInfo) {
          updateLocator({
            originalRoot: payload.restoreInfo.sourceRoot,
            lastRestoredTarget: payload.restoreInfo.targetRoot,
          });
        }
      }
      setError("");
    } catch (reason) {
      if (seq !== loadSeq.current) return;
      setError(reason instanceof Error ? reason.message : "加载失败");
    }
  };

  useEffect(() => { if (token) void load(token); }, []);

  const hasActiveQueueJob = Boolean(
    state?.bound &&
      (state.queue ?? []).some((job) => job.state === "starting" || job.state === "running"),
  );

  useEffect(() => {
    if (!token || !hasActiveQueueJob || !state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    let active = true;
    let inFlight = false;
    const refreshQueue = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const [queueRes, approvalsRes, sessionsRes, codexRes] = await Promise.all([
          fetch("/api/queue", { headers: { "x-pa-token": token } }),
          fetch("/api/agent-approvals", { headers: { "x-pa-token": token } }),
          fetch("/api/agent-sessions", { headers: { "x-pa-token": token } }),
          fetch("/api/providers/codex", { headers: { "x-pa-token": token } }),
        ]);
        if (!queueRes.ok) return;
        const latest = await queueRes.json() as QueueJob[];
        const latestApprovals = approvalsRes.ok ? (await approvalsRes.json() as AgentApprovalSummary[]) : undefined;
        const latestSessions = sessionsRes.ok ? (await sessionsRes.json() as AgentSessionSummary[]) : undefined;
        const latestCodex = codexRes.ok ? (await codexRes.json() as CodexStatusSummary) : undefined;
        if (!active || queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) {
          return;
        }
        setState((previous) => (previous ? {
          ...previous,
          queue: latest,
          ...(latestApprovals !== undefined ? { agentApprovals: latestApprovals } : {}),
          ...(latestSessions !== undefined ? { agentSessions: latestSessions } : {}),
          ...(latestCodex !== undefined ? { codexStatus: latestCodex } : {}),
        } : previous));
        if (!latest.some((job) => job.state === "starting" || job.state === "running")) {
          active = false;
          await load();
        }
      } catch {
        // transient polling error ignored until next tick
      } finally {
        inFlight = false;
      }
    };
    void refreshQueue();
    const timer = setInterval(() => {
      void refreshQueue();
    }, 120);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [hasActiveQueueJob, token, state?.workspaceBinding?.epoch, state?.workspaceBinding?.projectId]);

  useEffect(() => {
    selectedRef.current = selectedRun;
    runSeq.current += 1;
    const generation = runSeq.current;
    if (!selectedRun) return;
    const read = async () => {
      if (runInFlight.current) return;
      runInFlight.current = true;
      try {
        const runsRequest = fetch("/api/runs", { headers: { "x-pa-token": token } });
        const logsRequest = fetch(`/api/runs/${selectedRun}/logs?stream=stdout&offset=0`,
          { headers: { "x-pa-token": token } });
        const runsResponse = await runsRequest;
        if (!runsResponse.ok) throw new Error("Run 列表读取失败");
        const latest = await runsResponse.json() as Run[];
        if (generation === runSeq.current && selectedRef.current === selectedRun) {
          setState((previous) => previous ? { ...previous, runs: latest } : previous);
        }
        const response = await logsRequest;
        if (!response.ok) throw new Error("日志读取失败");
        const data = await response.json() as {
          bytes_base64: string;
          materialsCleaned?: boolean;
          cleanupNote?: string;
        };
        if (generation === runSeq.current && selectedRef.current === selectedRun) {
          if (data.materialsCleaned) {
            setRunLogs(data.cleanupNote ?? "原运行材料已清理");
          } else {
            setRunLogs(new TextDecoder().decode(Uint8Array.from(atob(data.bytes_base64), (c) => c.charCodeAt(0))));
          }
        }
      } catch (reason) {
        if (generation === runSeq.current) {
          setError(reason instanceof Error ? reason.message : "Run 读取失败");
        }
      } finally {
        runInFlight.current = false;
      }
    };
    void read();
    const timer = setInterval(() => { void read(); }, 500);
    return () => { clearInterval(timer); };
  }, [selectedRun, token]);

  const connect = async () => {
    localStorage.setItem(tokenKey, tokenInput);
    setToken(tokenInput);
    viewerRef.current = viewer;
    await load(tokenInput);
  };

  const post = async (path: string, payload: unknown) => {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": token },
      body: JSON.stringify(payload),
    });
    const parsed = await response.json() as { error?: string; code?: string };
    if (!response.ok) {
      const err = new Error(parsed.error ?? "请求失败") as Error & { code?: string };
      err.code = parsed.code;
      throw err;
    }
    return parsed as unknown;
  };

  const bind = async () => {
    try { await post("/api/workspace", { path: projectPath, name: projectName }); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "绑定失败"); }
  };

  const send = async (message: ComposerMessage, requestId: string): Promise<boolean> => {
    setSending(true);
    try {
      await post("/api/messages", {
        roleId: message.roleId, author: "user", body: message.body,
        requestId, attachments: message.attachments,
      });
      await load();
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "发送失败");
      return false;
    } finally { setSending(false); }
  };

  const addRole = async (name: string, kind: string, agentConfig: string) => {
    try { await post("/api/roles", { name, kind, agentConfig }); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "添加角色失败"); }
  };
  const createTask = async (title: string) => {
    try { await post("/api/tasks", { title, requestId: crypto.randomUUID() }); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "创建任务失败"); }
  };
  const createRound = async (taskId: string, title: string) => {
    try { await post("/api/rounds", { taskId, title, requestId: crypto.randomUUID() }); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "创建 round 失败"); }
  };
  const startRun = async (taskId: string, roundId: string, acknowledgeUnknownRunId?: string) => {
    try {
      const run = await post("/api/runs", {
        taskId, roundId, backend: "local-diagnostic", requestId: crypto.randomUUID(),
        acknowledgeUnknownRunId,
      }) as Run;
      setSelectedRun(run.id); setRunLogs(""); await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "启动失败"); }
  };
  const cancelRun = async (id: string) => {
    try { await post(`/api/runs/${id}/cancel`, {}); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "取消失败"); }
  };

  const checkCodex = async () => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCodexBusy(true);
    setCodexStatusMessage("");
    try {
      const checked = await post("/api/providers/codex/check", {
        workspaceBinding: state.workspaceBinding,
      }) as CodexStatusSummary;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCodexStatusMessage(`Codex 检查：${providerStatusLabel(checked.status)} (${checked.status})${checked.reason ? ` - ${checked.reason}` : ""}`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "检查 Codex 连接失败";
      setCodexStatusMessage(message);
      setError(message);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCodexBusy(false);
      }
    }
  };

  const submitCodexTask = async (input: {
    taskId: string;
    roundId: string;
    roleId: string;
    candidateId: string;
    sessionId: string | null;
    model: string;
    prompt: string;
  }) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCodexBusy(true);
    setCodexStatusMessage("");
    try {
      const agentReq = await post("/api/agent-requests", {
        workspaceBinding: state.workspaceBinding,
        requestId: crypto.randomUUID(),
        taskId: input.taskId,
        roundId: input.roundId,
        roleId: input.roleId,
        candidateId: input.candidateId,
        sessionId: input.sessionId,
        model: input.model,
        prompt: input.prompt,
      }) as AgentRequestSummary;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const job = await post("/api/queue", {
        workspaceBinding: state.workspaceBinding,
        taskId: input.taskId,
        roundId: input.roundId,
        backend: "codex-app-server",
        backendVersion: state.codexStatus?.backendVersion ?? "0.169.0-alpha.11.1-adapter.1",
        requestId: crypto.randomUUID(),
        agentRequestId: agentReq.id,
      }) as QueueJob;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCodexStatusMessage(`Codex 任务已入队：#${job.sequence} (${job.state})`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "提交 Codex 任务失败";
      setCodexStatusMessage(message);
      setError(message);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCodexBusy(false);
      }
    }
  };

  const decideApproval = async (
    approval: AgentApprovalSummary,
    decision: "accept" | "decline" | "cancel",
  ) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCodexBusy(true);
    setCodexStatusMessage("");
    try {
      const updated = await post(`/api/agent-approvals/${encodeURIComponent(approval.id)}/decision`, {
        workspaceBinding: state.workspaceBinding,
        requestId: crypto.randomUUID(),
        threadId: approval.threadId,
        turnId: approval.turnId,
        attempt: approval.attempt,
        decision,
      }) as AgentApprovalSummary;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCodexStatusMessage(`审批已提交：${updated.decision ?? decision} (${updated.state})`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "提交审批失败";
      setCodexStatusMessage(message);
      setError(message);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCodexBusy(false);
      }
    }
  };

  const closeAgentSession = async (sessionId: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCodexBusy(true);
    setCodexStatusMessage("");
    try {
      const closed = await post(`/api/agent-sessions/${encodeURIComponent(sessionId)}/close`, {
        workspaceBinding: state.workspaceBinding,
      }) as AgentSessionSummary;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCodexStatusMessage(`会话已关闭：${closed.id.slice(0, 8)} (${closed.status})`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "关闭会话失败";
      setCodexStatusMessage(message);
      setError(message);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCodexBusy(false);
      }
    }
  };

  const enqueueJob = async (taskId: string, roundId: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const job = await post("/api/queue", {
        workspaceBinding: state.workspaceBinding,
        taskId,
        roundId,
        backend: "local-diagnostic",
        backendVersion: "1",
        requestId: crypto.randomUUID(),
      }) as QueueJob;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      setQueueStatus(`已加入队列：#${job.sequence} (${job.state})`);
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "加入队列失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const startNextQueue = async () => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const started = await post("/api/queue/start", {
        workspaceBinding: state.workspaceBinding,
      }) as QueueJob | null;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      if (started?.runId) {
        setSelectedRun(started.runId);
        setRunLogs("");
      }
      setQueueStatus(started ? `已启动队列项 #${started.sequence} (${started.state})` : "队列为空");
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "启动队列失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const cancelQueueJob = async (id: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const job = await post(`/api/queue/${encodeURIComponent(id)}/cancel`, {
        workspaceBinding: state.workspaceBinding,
      }) as QueueJob;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      setQueueStatus(`队列项 #${job.sequence} 已更新为 ${job.state}`);
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "取消队列失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const recoverQueueJob = async (id: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const job = await post(`/api/queue/${encodeURIComponent(id)}/recover`, {
        workspaceBinding: state.workspaceBinding,
      }) as QueueJob;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      setQueueStatus(`恢复结果：#${job.sequence} -> ${job.state}`);
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "恢复队列失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const acknowledgeQueueJob = async (id: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const job = await post(`/api/queue/${encodeURIComponent(id)}/acknowledge`, {
        workspaceBinding: state.workspaceBinding,
        requestId: crypto.randomUUID(),
        allowNewExecution: true,
      }) as QueueJob;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      setQueueStatus(`已确认未知结果：#${job.sequence}`);
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "确认未知结果失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const createBackupAction = async (forceNew = false) => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const shouldRotate =
      forceNew ||
      !locator.backupOperationId ||
      (Boolean(locator.completedBackupOperationId) && locator.completedBackupOperationId === locator.backupOperationId);
    const opId = shouldRotate ? makeOpId("bk") : locator.backupOperationId;
    if (opId !== locator.backupOperationId || locator.completedBackupOperationId) {
      updateLocator({ backupOperationId: opId, completedBackupOperationId: "" });
    }
    const includeProjectPaths = locator.backupIncludePaths
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/backups/create", {
        workspaceBinding: state.workspaceBinding,
        projectId: state.workspace.projectId,
        operationId: opId,
        destinationRoot: locator.backupDestination.trim(),
        includeProjectPaths,
      }) as { backupPath: string; manifestHash: string; backupId: string; counts: { logicalFiles: number; uniqueBlobs: number } };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      updateLocator({
        backupOperationId: opId,
        completedBackupOperationId: opId,
        backupPath: res.backupPath,
        backupManifestHash: res.manifestHash,
      });
      setBackupStatus(`备份完成：${res.backupId}（文件 ${res.counts.logicalFiles}，对象 ${res.counts.uniqueBlobs}）`);
    } catch (reason) {
      const err = reason as Error & { code?: string };
      if (err.code === "RECOVERY_REQUIRED") {
        setBackupStatus("检测到未完成备份，请点击“继续备份”完成恢复。");
      }
      setError(err.message ?? "创建备份失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const verifyBackupAction = async () => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/backups/verify", {
        workspaceBinding: state.workspaceBinding,
        backupPath: locator.backupPath.trim(),
        expectedProjectId: state.workspace.projectId,
        expectedManifestHash: locator.backupManifestHash.trim(),
      }) as { backupId: string; manifestHash: string; counts: { logicalFiles: number; uniqueBlobs: number } };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setBackupStatus(`校验通过：${res.backupId}（文件 ${res.counts.logicalFiles}，对象 ${res.counts.uniqueBlobs}）`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "校验备份失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const recoverBackupAction = async () => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const opId = locator.backupOperationId;
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/backups/recover", {
        workspaceBinding: state.workspaceBinding,
        projectId: state.workspace.projectId,
        operationId: opId,
        destinationRoot: locator.backupDestination.trim(),
      }) as { backupPath: string; manifestHash: string; backupId: string; counts: { logicalFiles: number; uniqueBlobs: number } };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      updateLocator({
        backupOperationId: opId,
        completedBackupOperationId: opId,
        backupPath: res.backupPath,
        backupManifestHash: res.manifestHash,
      });
      setBackupStatus(`已继续并完成备份：${res.backupId}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "继续备份失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const createRestoreAction = async () => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/restores/create", {
        workspaceBinding: state.workspaceBinding,
        operationId: locator.restoreOperationId.trim(),
        backupPath: locator.backupPath.trim(),
        expectedProjectId: state.workspace.projectId,
        expectedManifestHash: locator.backupManifestHash.trim(),
        targetRoot: locator.restoreTarget.trim(),
      }) as { restoreId: string; targetRoot: string };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      updateLocator({ lastRestoredTarget: res.targetRoot });
      setRestoreStatus(`恢复完成（只读副本）：${res.targetRoot}`);
    } catch (reason) {
      const err = reason as Error & { code?: string };
      if (err.code === "RECOVERY_REQUIRED") {
        setRestoreStatus("检测到未完成恢复，请点击“继续恢复”。");
      }
      setError(err.message ?? "恢复到新目录失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const recoverRestoreAction = async () => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/restores/recover", {
        workspaceBinding: state.workspaceBinding,
        operationId: locator.restoreOperationId.trim(),
        backupPath: locator.backupPath.trim(),
        expectedProjectId: state.workspace.projectId,
        expectedManifestHash: locator.backupManifestHash.trim(),
        targetRoot: locator.restoreTarget.trim(),
      }) as { restoreId: string; targetRoot: string };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      updateLocator({ lastRestoredTarget: res.targetRoot });
      setRestoreStatus(`已继续并完成恢复（只读副本）：${res.targetRoot}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "继续恢复失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const openRestoredAction = async () => {
    const target = (locator.lastRestoredTarget || locator.restoreTarget).trim();
    if (!target) return;
    setBackupBusy(true);
    setError("");
    spaceSeq.current += 1;
    try {
      await post("/api/workspace", { path: target });
      setSelectedRun("");
      setRunLogs("");
      setRestoreStatus(`已打开恢复副本：${target}`);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "打开恢复副本失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const returnOriginalAction = async () => {
    const original = (state?.restoreInfo?.sourceRoot || locator.originalRoot).trim();
    if (!original) return;
    setBackupBusy(true);
    setError("");
    spaceSeq.current += 1;
    try {
      await post("/api/workspace", { path: original });
      setSelectedRun("");
      setRunLogs("");
      setRestoreStatus(`已返回原工作区：${original}`);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "返回原工作区失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const changeViewer = (value: string) => {
    viewerRef.current = value;
    setViewer(value);
    void load(token, value);
  };

  const refreshSpace = useCallback(async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!token || !activeBinding) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    try {
      const response = await fetch("/api/storage/manage", {
        headers: { "x-pa-token": token },
      });
      const payload = await response.json() as SpaceSnapshot & {
        error?: string;
        workspaceBinding?: WorkspaceBinding | null;
      };
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      if (payload.workspaceBinding && bindingKey(payload.workspaceBinding) !== expectedKey) return;
      if (!response.ok) {
        setSpaceStatus(payload.error ?? "空间统计加载失败");
        return;
      }
      setSpaceSnapshot(payload);
      setSpaceSelectedIds((previous) =>
        previous.filter((id) => payload.entries.some((e) => e.resourceId === id && e.presence !== "cleaned")),
      );
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus(reason instanceof Error ? reason.message : "空间统计加载失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  }, [token, state?.workspaceBinding]);

  const toggleSpaceResource = (resourceId: string) => {
    setSpaceSelectedIds((previous) =>
      previous.includes(resourceId)
        ? previous.filter((item) => item !== resourceId)
        : [...previous, resourceId],
    );
  };

  const releaseConsumerAction = async (
    resourceId: string,
    consumerId: string,
    expectedLifecycleVersion: number,
  ) => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!state?.workspace || !activeBinding) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      await post("/api/storage/release", {
        workspaceBinding: activeBinding,
        projectId: state.workspace.projectId,
        operationId: makeOpId("rel"),
        resourceId,
        consumerId,
        expectedLifecycleVersion,
      });
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpacePlan(null);
      setSpaceStatus(`已释放引用：${consumerId}`);
      await refreshSpace();
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      const err = reason as Error;
      setSpaceStatus(err.message ?? "释放引用失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const planSpaceCleanupAction = async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!state?.workspace || !activeBinding || spaceSelectedIds.length === 0) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      const plan = await post("/api/storage/plan", {
        workspaceBinding: activeBinding,
        projectId: state.workspace.projectId,
        operationId: makeOpId("plan"),
        resourceIds: spaceSelectedIds,
      }) as SpacePlan;
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpacePlan(plan);
      setSpaceResult(null);
      setSpaceStatus(
        plan.status === "ready"
          ? `已生成清理计划：${plan.targets.length} 项就绪`
          : `清理计划被阻塞：${plan.blocked.map((b) => b.reasons.join("/")).join("；")}`,
      );
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus(reason instanceof Error ? reason.message : "生成清理计划失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const executeSpaceCleanupAction = async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!state?.workspace || !activeBinding || !spacePlan) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    const execReq = {
      operationId: spacePlan.operationId,
      planId: spacePlan.planId,
      expectedPlanHash: spacePlan.planHash,
    };
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      const res = await post("/api/storage/execute", {
        workspaceBinding: activeBinding,
        projectId: state.workspace.projectId,
        ...execReq,
        confirmed: true,
      }) as SpaceExecutionResult;
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceResult(res);
      if (res.status === "cleaned") {
        setSelectedRecoveryOpId("");
        setSpacePlan(null);
        setSpaceSelectedIds([]);
        setSpaceStatus(`清理完成：已清理 ${res.cleanedResourceIds.length} 项`);
      } else {
        setSelectedRecoveryOpId(res.operationId);
        setSpaceStatus(`部分或受阻清理：请处理阻塞项后点击“继续清理”`);
      }
      await refreshSpace();
      await load();
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus(reason instanceof Error ? reason.message : "确认清理失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const spaceOperationsSource = spaceSnapshot?.operations ?? state?.spaceOperations;
  const spaceRecovery = resolveSpaceRecoveryState(
    spaceOperationsSource,
    state?.workspace?.projectId,
    selectedRecoveryOpId,
  );

  const recoverSpaceCleanupAction = async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    const activeLocator = spaceRecovery.activeLocator;
    if (!state?.workspace || !activeBinding || !activeLocator || spaceRecovery.malformedError) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      const res = await post("/api/storage/recover", {
        workspaceBinding: activeBinding,
        projectId: activeLocator.projectId,
        operationId: activeLocator.operationId,
        planId: activeLocator.planId,
        expectedPlanHash: activeLocator.expectedPlanHash,
        confirmed: true,
      }) as SpaceExecutionResult;
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceResult(res);
      if (res.status === "cleaned") {
        setSelectedRecoveryOpId("");
        setSpacePlan(null);
        setSpaceSelectedIds([]);
        setSpaceStatus(`继续清理完成：已清理 ${res.cleanedResourceIds.length} 项`);
      } else {
        setSelectedRecoveryOpId(res.operationId);
        setSpaceStatus(`继续清理后仍有待处理项，请再次重试`);
      }
      await refreshSpace();
      await load();
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus(reason instanceof Error ? reason.message : "继续清理失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const closeSettings = useCallback(() => {
    setSettings(false);
    requestAnimationFrame(() => { settingsBtnRef.current?.focus(); });
  }, []);

  const download = async (attachment: Attachment) => {
    const query = viewer === "owner" ? "" : `?roleId=${encodeURIComponent(viewer)}`;
    const response = await fetch(`/api/objects/${attachment.sha256}${query}`, { headers: { "x-pa-token": token } });
    if (!response.ok) { setError("附件读取被拒绝或已损坏"); return; }
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = attachment.name; anchor.click();
    URL.revokeObjectURL(url);
  };

  if (!token) {
    return (
      <main className="login">
        <h1>Personal Agent 工作区</h1>
        <p>首次使用：输入本机会话令牌。令牌只保存在浏览器本地，不写入 URL、日志或数据库。</p>
        {error && <p role="alert" className="error">{error}</p>}
        <input aria-label="session-token" value={tokenInput} onChange={(event) => setTokenInput(event.target.value)} />
        <button onClick={() => void connect()}>连接</button>
      </main>
    );
  }
  if (!state) {
    return (
      <main className="login">
        <h1>Personal Agent 工作区</h1>
        {error && <p role="alert" className="error">{error}</p>}
        <p>令牌可能无效，可直接更正后重试。</p>
        <input aria-label="session-token" value={tokenInput} onChange={(event) => setTokenInput(event.target.value)} />
        <button onClick={() => void connect()}>使用新令牌连接</button>
      </main>
    );
  }
  if (!state.bound) {
    return (
      <main className="login">
        <h1>绑定本地工作区</h1>
        <p>仅访问你明确选择并初始化的项目目录；不会扫描源码。</p>
        {error && <p role="alert" className="error">{error}</p>}
        <input aria-label="project-path" value={projectPath} onChange={(event) => setProjectPath(event.target.value)} placeholder="项目目录绝对路径" />
        <input aria-label="workspace-name" value={projectName} onChange={(event) => setProjectName(event.target.value)} />
        <button onClick={() => void bind()}>初始化或打开工作区</button>
      </main>
    );
  }

  const isRestoredReadOnly = state.workspaceMode === "restored-read-only";

  return (
    <main className="workbench">
      <aside className="sessions" aria-label="sessions">
        <h2>会话</h2>
        <button className="session active">{state.workspace?.name}</button>
        <p className="meta">{state.workspace?.dataPath}</p>
        <p className="meta">项目 {state.workspace?.projectId.slice(0, 8)}</p>
        {isRestoredReadOnly && <p className="meta">模式：恢复副本（只读）</p>}
      </aside>
      <section className="chat">
        <header className="chat-header">
          <div>
            <h1>{state.workspace?.name}</h1>
            <p>
              {isRestoredReadOnly
                ? "恢复副本（只读模式） · 禁止写入与诊断运行"
                : `本地群聊 · Codex ${providerStatusLabel(state.codexStatus?.status ?? "unconfigured")}${state.codexStatus?.running ? "（运行中）" : ""}`}
            </p>
          </div>
          <button ref={settingsBtnRef} type="button" onClick={() => setSettings(true)}>群设置</button>
        </header>
        {isRestoredReadOnly && (
          <div className="readonly-banner" role="status">
            <span>当前为恢复副本（只读模式），可查看消息、附件、关系图与历史 Run，并可校验备份；可在“群设置”中返回原工作区。</span>
          </div>
        )}
        {error && <p role="alert" className="error">{error}</p>}
        <div className="messages" aria-label="messages">
          {state.messages?.length === 0 && <p className="empty">还没有消息。发送第一条消息，或先在群设置配置角色。</p>}
          {state.messages?.map((message) => {
            const mine = message.author === "user";
            const role = state.roles?.find((item) => item.id === message.roleId);
            return (
              <article key={message.id} className={`message ${mine ? "right" : "left"}`}>
                <div className="avatar">{mine ? "我" : message.author.slice(0, 1)}</div>
                <div className="bubble">
                  <strong>{mine ? "用户" : message.author}</strong>
                  {!mine && role && <span className="role-meta">{role.name} · {role.kind}</span>}
                  {message.source?.turnId && (
                    <span className="meta">
                      {" "}· thread/session {message.source.sessionId?.slice(0, 8) ?? "-"} · turn {message.source.turnId}
                      {message.source.attempt ? ` · attempt ${message.source.attempt}` : ""}
                    </span>
                  )}
                  <p>{message.body}</p>
                  {message.attachments.map((attachment) => (
                    <button key={attachment.sha256} className="attachment" onClick={() => void download(attachment)}>{attachment.name}</button>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
        {selectedRun && (
          <section className="run-detail" aria-label="run-detail">
            <header>
              <strong>本地诊断 Run {selectedRun.slice(0, 8)}</strong>
              <span>{state.runs?.find((run) => run.id === selectedRun)?.state ?? ""} · exit {state.runs?.find((run) => run.id === selectedRun)?.exitCode ?? "null"} · {state.runs?.find((run) => run.id === selectedRun)?.endReason ?? "pending"}{state.runs?.find((run) => run.id === selectedRun)?.materialsCleaned ? ` · ${state.runs?.find((run) => run.id === selectedRun)?.cleanupNote ?? "原运行材料已清理"}` : ""}</span>
              <button onClick={() => setSelectedRun("")}>关闭</button>
            </header>
            <pre aria-label="run-logs">{runLogs}</pre>
          </section>
        )}
        <ChatComposer roles={state.roles ?? []} sending={sending} readOnly={isRestoredReadOnly} onSend={send} />
      </section>
      {settings && (
        <GroupSettings
          state={state}
          viewer={viewer}
          onViewer={changeViewer}
          roundTask={roundTask}
          onRoundTask={setRoundTask}
          runTask={runTask}
          onRunTask={setRunTask}
          runRound={runRound}
          onRunRound={setRunRound}
          ack={ack}
          onAck={setAck}
          locator={locator}
          onLocatorChange={updateLocator}
          backupBusy={backupBusy}
          backupStatus={backupStatus}
          restoreStatus={restoreStatus}
          onAddRole={addRole}
          onCreateTask={createTask}
          onCreateRound={createRound}
          onStartRun={startRun}
          onCancelRun={cancelRun}
          onCreateBackup={() => createBackupAction(false)}
          onCreateNewBackup={() => createBackupAction(true)}
          onVerifyBackup={verifyBackupAction}
          onRecoverBackup={recoverBackupAction}
          onCreateRestore={createRestoreAction}
          onRecoverRestore={recoverRestoreAction}
          onOpenRestored={openRestoredAction}
          onReturnOriginal={returnOriginalAction}
          onSelectRun={(id) => { setSelectedRun(id); setRunLogs(""); }}
          onClose={closeSettings}
          spaceSnapshot={spaceSnapshot}
          spaceSelectedIds={spaceSelectedIds}
          onToggleSpaceResource={toggleSpaceResource}
          spacePlan={spacePlan}
          spaceResult={spaceResult}
          spaceStatus={spaceStatus}
          spaceBusy={spaceBusy}
          spaceRecovery={spaceRecovery}
          selectedRecoveryOpId={selectedRecoveryOpId}
          onSelectRecoveryOp={setSelectedRecoveryOpId}
          onRefreshSpace={refreshSpace}
          onReleaseConsumer={releaseConsumerAction}
          onPlanSpaceCleanup={planSpaceCleanupAction}
          onExecuteSpaceCleanup={executeSpaceCleanupAction}
          onRecoverSpaceCleanup={recoverSpaceCleanupAction}
          queueTask={queueTask}
          onQueueTask={setQueueTask}
          queueRound={queueRound}
          onQueueRound={setQueueRound}
          queueBusy={queueBusy}
          queueStatus={queueStatus}
          onEnqueueJob={enqueueJob}
          onStartNextQueue={startNextQueue}
          onCancelQueueJob={cancelQueueJob}
          onRecoverQueueJob={recoverQueueJob}
          onAcknowledgeQueueJob={acknowledgeQueueJob}
          codexBusy={codexBusy}
          codexStatusMessage={codexStatusMessage}
          onCheckCodex={checkCodex}
          onSubmitCodexTask={submitCodexTask}
          onDecideApproval={decideApproval}
          onCloseAgentSession={closeAgentSession}
        />
      )}
    </main>
  );
}
