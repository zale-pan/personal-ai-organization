import { useEffect, useRef, useState } from "react";

interface Role { id: string; name: string; kind: string; agentConfig: string; providerStatus: string }
interface Task { id: string; title: string; state: string; synthetic: boolean }
interface Node { id: string; label: string; kind: string }
interface Run {
  id: string;
  taskId: string;
  roundId: string;
  state: string;
  exitCode: number | null;
  endReason: string | null;
  materialsCleaned?: true;
  cleanupNote?: string;
}
export interface CodexStatusSummary {
  backend: string;
  backendVersion: string;
  cliVersion: string | null;
  model: string | null;
  executableConfigured: boolean;
  status: "unconfigured" | "auth_required" | "ready" | "error";
  checkedAt: string | null;
  reason: string | null;
  running: boolean;
}
export interface CandidateSummary {
  candidateId: string;
  taskId: string;
  roundId: string;
  state: string;
  sourcePath: string;
  materialsCleaned?: true;
}
export interface AgentRequestSummary {
  id: string;
  taskId: string;
  roundId: string;
  roleId: string;
  candidateId: string;
  sessionId: string | null;
  model: string;
  createdAt: string;
}
export interface AgentSessionSummary {
  id: string;
  roleId: string;
  candidateId: string;
  backend: string;
  backendVersion: string;
  threadId: string;
  model: string;
  status: "active" | "closed" | "unavailable";
  nativeAvailable: boolean;
  createdAt: string;
}
export interface AgentApprovalSummary {
  id: string;
  roleId: string;
  sessionId: string;
  threadId: string;
  turnId: string;
  itemId: string;
  attempt: number;
  jobId: string;
  runId: string;
  kind: "command" | "file" | "permissions";
  payload: Record<string, unknown>;
  state: "pending" | "decided" | "expired";
  decision: "accept" | "decline" | "cancel" | null;
  createdAt: string;
  decidedAt: string | null;
  expiredAt: string | null;
}

export function providerStatusLabel(status: string): string {
  switch (status) {
    case "unconfigured":
      return "未配置";
    case "auth_required":
      return "需登录";
    case "ready":
      return "可连接";
    case "running":
      return "运行中";
    case "error":
      return "故障";
    default:
      return "未连接";
  }
}
export interface SpaceConsumer {
  consumerId: string;
  taskId: string;
  roundId: string;
  reason: string;
  releaseCondition: string;
  nextTrigger: string;
  state: "active" | "released";
}
export interface SpaceEntry {
  resourceId: string;
  kind: string;
  producerId: string;
  taskId: string;
  roundId: string;
  path: string;
  presence: string;
  logicalBytes: number | null;
  decision: string;
  reasons: string[];
  consumers: SpaceConsumer[];
  cleanupState?: "cleaned";
}
export interface SpaceSnapshot {
  projectId: string;
  entries: SpaceEntry[];
  totals: {
    registeredPathBytes: number;
    logicalReferencedBytes: number;
    allocatedBytes: null;
  };
  protectedPaths: Array<{ path: string; reason: string }>;
  roundVersions?: Record<string, number>;
  operations?: PersistedSpaceOperation[];
}
export interface SpacePlan {
  planId: string;
  planHash: string;
  projectId: string;
  operationId: string;
  status: "ready" | "blocked";
  targets: Array<{ resourceId: string; path: string; logicalBytes: number }>;
  blocked: Array<{ resourceId: string; path: string; reasons: string[] }>;
  cost: {
    logicalReclaimableBytes: number;
    allocatedReclaimableBytes: null;
    targetCount: number;
    coveredResourceCount: number;
  };
}
export interface SpaceExecutionResult {
  status: "cleaned" | "partial" | "blocked";
  operationId: string;
  planId: string;
  projectId: string;
  cleanedResourceIds: string[];
  remaining: Array<{ resourceId: string; path: string; reasons: string[]; nextTrigger: string; message?: string }>;
  cost: {
    logicalDeletedBytes: number;
    allocatedDeletedBytes: null;
  };
}
export interface BackupRestoreLocator {
  originalRoot: string;
  backupIncludePaths: string;
  backupDestination: string;
  backupOperationId: string;
  completedBackupOperationId?: string;
  backupPath: string;
  backupManifestHash: string;
  restoreTarget: string;
  restoreOperationId: string;
  lastRestoredTarget: string;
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

export interface PersistedSpaceOperation {
  operationId: string;
  planId: string;
  projectId: string;
  expectedPlanHash?: string;
  status: string;
  recoverable?: boolean;
  cleanedResourceIds: string[];
  remaining: Array<{ resourceId: string; path: string; reasons: string[]; nextTrigger: string; message?: string }>;
  updatedAt: string;
}

export interface SpaceRecoveryLocator {
  operationId: string;
  planId: string;
  projectId: string;
  expectedPlanHash: string;
  status: string;
  updatedAt: string;
}

export interface SpaceRecoveryState {
  validOps: SpaceRecoveryLocator[];
  activeLocator: SpaceRecoveryLocator | null;
  requiresSelection: boolean;
  malformedError: string;
}

const STRICT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HEX64_HASH_RE = /^[a-f0-9]{64}$/;

export function resolveSpaceRecoveryState(
  operations: readonly PersistedSpaceOperation[] | undefined,
  currentProjectId: string | undefined,
  selectedOperationId: string,
): SpaceRecoveryState {
  if (!Array.isArray(operations) || operations.length === 0 || !currentProjectId) {
    return { validOps: [], activeLocator: null, requiresSelection: false, malformedError: "" };
  }
  const validOps: SpaceRecoveryLocator[] = [];
  for (const op of operations) {
    if (!op || typeof op !== "object") {
      return {
        validOps: [],
        activeLocator: null,
        requiresSelection: false,
        malformedError: "恢复定位信息格式无效，已阻断继续清理（不会自动生成或猜测计划哈希）。",
      };
    }
    if (op.status === "cleaned" && op.recoverable === false) {
      continue;
    }
    const opIdOk = typeof op.operationId === "string" && STRICT_ID_RE.test(op.operationId);
    const planIdOk = typeof op.planId === "string" && STRICT_ID_RE.test(op.planId);
    const projectOk = typeof op.projectId === "string" && op.projectId === currentProjectId;
    const hashOk = typeof op.expectedPlanHash === "string" && HEX64_HASH_RE.test(op.expectedPlanHash);
    const statusOk =
      (op.status === "pending" || op.status === "partial" || op.status === "blocked") &&
      op.recoverable === true;

    if (!opIdOk || !planIdOk || !projectOk || !hashOk || !statusOk) {
      return {
        validOps: [],
        activeLocator: null,
        requiresSelection: false,
        malformedError:
          "恢复定位信息损坏或缺少必需字段（expectedPlanHash / planId / operationId / projectId / status），已阻断继续清理。",
      };
    }
    validOps.push({
      operationId: op.operationId,
      planId: op.planId,
      projectId: op.projectId,
      expectedPlanHash: op.expectedPlanHash!,
      status: op.status,
      updatedAt: typeof op.updatedAt === "string" ? op.updatedAt : "",
    });
  }
  if (validOps.length === 0) {
    return { validOps: [], activeLocator: null, requiresSelection: false, malformedError: "" };
  }
  if (validOps.length === 1) {
    return { validOps, activeLocator: validOps[0], requiresSelection: false, malformedError: "" };
  }
  const selected = validOps.find((item) => item.operationId === selectedOperationId) ?? null;
  return { validOps, activeLocator: selected, requiresSelection: true, malformedError: "" };
}

export interface QueueJob {
  id: string;
  projectId: string;
  taskId: string;
  roundId: string;
  sequence: number;
  backend: string;
  state: string;
  requestId: string;
  agentRequestId?: string | null;
  runId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  unknownAcknowledged?: boolean;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

interface State {
  workspaceMode?: "read-write" | "restored-read-only" | null;
  restoreId?: string | null;
  restoreInfo?: RestoreInfoSummary | null;
  roles?: Role[]; tasks?: Task[]; runs?: Run[];
  candidates?: CandidateSummary[];
  codexStatus?: CodexStatusSummary | null;
  agentRequests?: AgentRequestSummary[];
  agentSessions?: AgentSessionSummary[];
  agentApprovals?: AgentApprovalSummary[];
  queue?: QueueJob[];
  queueAcknowledgedIds?: string[];
  graph?: { nodes: Node[]; edges: Array<{ from: string; to: string }> };
  spaceOperations?: PersistedSpaceOperation[];
}

export function GroupSettings({
  state,
  viewer,
  onViewer,
  onAddRole,
  onCreateTask,
  onCreateRound,
  onStartRun,
  onCancelRun,
  onSelectRun,
  onClose,
  roundTask,
  onRoundTask,
  runTask,
  onRunTask,
  runRound,
  onRunRound,
  ack,
  onAck,
  locator,
  onLocatorChange,
  backupBusy,
  backupStatus,
  restoreStatus,
  onCreateBackup,
  onCreateNewBackup,
  onVerifyBackup,
  onRecoverBackup,
  onCreateRestore,
  onRecoverRestore,
  onOpenRestored,
  onReturnOriginal,
  spaceSnapshot,
  spaceSelectedIds,
  onToggleSpaceResource,
  spacePlan,
  spaceResult,
  spaceStatus,
  spaceBusy,
  spaceRecovery,
  selectedRecoveryOpId,
  onSelectRecoveryOp,
  onRefreshSpace,
  onReleaseConsumer,
  onPlanSpaceCleanup,
  onExecuteSpaceCleanup,
  onRecoverSpaceCleanup,
  queueTask,
  onQueueTask,
  queueRound,
  onQueueRound,
  queueBusy,
  queueStatus,
  onEnqueueJob,
  onStartNextQueue,
  onCancelQueueJob,
  onRecoverQueueJob,
  onAcknowledgeQueueJob,
  codexBusy,
  codexStatusMessage,
  onCheckCodex,
  onSubmitCodexTask,
  onDecideApproval,
  onCloseAgentSession,
}: {
  state: State;
  viewer: string;
  onViewer: (value: string) => void;
  roundTask: string;
  onRoundTask: (value: string) => void;
  runTask: string;
  onRunTask: (value: string) => void;
  runRound: string;
  onRunRound: (value: string) => void;
  ack: string;
  onAck: (value: string) => void;
  locator: BackupRestoreLocator;
  onLocatorChange: (patch: Partial<BackupRestoreLocator>) => void;
  backupBusy: boolean;
  backupStatus: string;
  restoreStatus: string;
  onAddRole: (name: string, kind: string, agent: string) => Promise<void>;
  onCreateTask: (title: string) => Promise<void>;
  onCreateRound: (taskId: string, title: string) => Promise<void>;
  onStartRun: (taskId: string, roundId: string, acknowledge?: string) => Promise<void>;
  onCancelRun: (id: string) => Promise<void>;
  onCreateBackup: () => Promise<void>;
  onCreateNewBackup: () => Promise<void>;
  onVerifyBackup: () => Promise<void>;
  onRecoverBackup: () => Promise<void>;
  onCreateRestore: () => Promise<void>;
  onRecoverRestore: () => Promise<void>;
  onOpenRestored: () => Promise<void>;
  onReturnOriginal: () => Promise<void>;
  onSelectRun: (id: string) => void;
  onClose: () => void;
  spaceSnapshot: SpaceSnapshot | null;
  spaceSelectedIds: string[];
  onToggleSpaceResource: (resourceId: string) => void;
  spacePlan: SpacePlan | null;
  spaceResult: SpaceExecutionResult | null;
  spaceStatus: string;
  spaceBusy: boolean;
  spaceRecovery: SpaceRecoveryState;
  selectedRecoveryOpId: string;
  onSelectRecoveryOp: (operationId: string) => void;
  onRefreshSpace: () => Promise<void>;
  onReleaseConsumer: (resourceId: string, consumerId: string, expectedLifecycleVersion: number) => Promise<void>;
  onPlanSpaceCleanup: () => Promise<void>;
  onExecuteSpaceCleanup: () => Promise<void>;
  onRecoverSpaceCleanup: () => Promise<void>;
  queueTask: string;
  onQueueTask: (value: string) => void;
  queueRound: string;
  onQueueRound: (value: string) => void;
  queueBusy: boolean;
  queueStatus: string;
  onEnqueueJob: (taskId: string, roundId: string) => Promise<void>;
  onStartNextQueue: () => Promise<void>;
  onCancelQueueJob: (id: string) => Promise<void>;
  onRecoverQueueJob: (id: string) => Promise<void>;
  onAcknowledgeQueueJob: (id: string) => Promise<void>;
  codexBusy: boolean;
  codexStatusMessage: string;
  onCheckCodex: () => Promise<void>;
  onSubmitCodexTask: (input: {
    taskId: string;
    roundId: string;
    roleId: string;
    candidateId: string;
    sessionId: string | null;
    model: string;
    prompt: string;
  }) => Promise<void>;
  onDecideApproval: (
    approval: AgentApprovalSummary,
    decision: "accept" | "decline" | "cancel",
  ) => Promise<void>;
  onCloseAgentSession: (sessionId: string) => Promise<void>;
}) {
  const [roleName, setRoleName] = useState("");
  const [roleKind, setRoleKind] = useState("implementation");
  const [roleAgent, setRoleAgent] = useState("none");
  const [taskTitle, setTaskTitle] = useState("");
  const [roundTitle, setRoundTitle] = useState("");
  const [codexTask, setCodexTask] = useState("");
  const [codexRound, setCodexRound] = useState("");
  const [codexRole, setCodexRole] = useState("");
  const [codexCandidate, setCodexCandidate] = useState("");
  const [codexSession, setCodexSession] = useState("");
  const [codexModel, setCodexModel] = useState("");
  const [codexPrompt, setCodexPrompt] = useState("");
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const isRestoredReadOnly = state.workspaceMode === "restored-read-only";
  const tasks = state.tasks ?? [];
  const rounds = state.graph?.nodes.filter((node) => node.kind === "round") ?? [];
  const candidates = (state.candidates ?? []).filter((candidate) => !candidate.materialsCleaned);
  const codexRoles = (state.roles ?? []).filter(
    (role) => role.agentConfig === "codex-app-server" || role.agentConfig === "codex",
  );
  const selectableCodexRoles = codexRoles.length > 0 ? codexRoles : (state.roles ?? []);
  const activeAgentSessions = (state.agentSessions ?? []).filter(
    (session) =>
      session.status === "active" &&
      session.nativeAvailable &&
      (!codexRole || session.roleId === codexRole) &&
      (!codexCandidate || session.candidateId === codexCandidate),
  );
  const effectiveCodexModel = codexModel.trim() || state.codexStatus?.model || "";
  const unknown = state.runs?.find((run) => run.state === "interrupted_unknown");
  const totalRuns = state.runs?.length ?? 0;
  const succeeded = state.runs?.filter((run) => run.state === "succeeded").length ?? 0;
  const originalRootAvailable = Boolean(state.restoreInfo?.sourceRoot || locator.originalRoot);
  const restoredTargetAvailable = Boolean(locator.lastRestoredTarget || locator.restoreTarget.trim());
  const hasQueuedJob = (state.queue ?? []).some((job) => job.state === "queued");

  useEffect(() => {
    closeBtnRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => { window.removeEventListener("keydown", onKeyDown); };
  }, [onClose]);

  return (
    <aside className="settings" aria-label="group-settings">
      <header>
        <h2>群设置</h2>
        <button ref={closeBtnRef} type="button" onClick={onClose}>返回群聊</button>
      </header>
      {isRestoredReadOnly && (
        <div className="status-box" role="status">
          <strong>当前为恢复副本（只读模式）</strong>
          <div>restoreId: {state.restoreId ?? "未知"}</div>
          {state.restoreInfo?.sourceRoot && <div>原工作区: {state.restoreInfo.sourceRoot}</div>}
        </div>
      )}
      <section>
        <h3>成员与角色</h3>
        <ul>{state.roles?.map((role) => <li key={role.id}>{role.name} · {role.kind} · Agent {role.agentConfig} · {providerStatusLabel(role.providerStatus)}</li>)}</ul>
        <input aria-label="role-name" disabled={isRestoredReadOnly} value={roleName} onChange={(event) => setRoleName(event.target.value)} placeholder="角色名称" />
        <select aria-label="role-kind" disabled={isRestoredReadOnly} value={roleKind} onChange={(event) => setRoleKind(event.target.value)}>
          <option value="implementation">实施</option><option value="review">审核</option><option value="discussion">讨论</option>
        </select>
        <select aria-label="role-agent" disabled={isRestoredReadOnly} value={roleAgent} onChange={(event) => setRoleAgent(event.target.value)}>
          <option value="none">未连接 Agent</option>
          <option value="claude-code">Claude Code（未连接）</option>
          <option value="codex">Codex（未连接）</option>
          <option value="codex-app-server">Codex app-server</option>
          <option value="deepseek-harness">DeepSeek Harness（未连接）</option>
        </select>
        <button type="button" disabled={isRestoredReadOnly} onClick={() => void onAddRole(roleName, roleKind, roleAgent).then(() => setRoleName(""))}>添加角色</button>
      </section>
      <section>
        <h3>视角与恢复</h3>
        <label>消息视角：
          <select aria-label="viewer" value={viewer} onChange={(event) => onViewer(event.target.value)}>
            <option value="owner">用户所有者（全局）</option>
            {state.roles?.map((role) => <option key={role.id} value={role.id}>{role.name}（角色会话）</option>)}
          </select>
        </label>
        <p>重开已绑定项目会恢复原有 project_id、角色、消息、附件、任务与 round；不重复初始化。</p>
      </section>
      <section>
        <h3>整体进度</h3>
        <p>任务 {tasks.length} · round {rounds.length} · Run {totalRuns} · 成功 {succeeded}</p>
        <p>Run 成功不等于任务已验收；正式审核状态未接入。</p>
      </section>
      <section>
        <h3>任务与 round</h3>
        <ul>
          {tasks.map((task) => <li key={task.id}>{task.title} · {task.state}{task.synthetic ? " · synthetic" : ""}</li>)}
          {rounds.map((round) => <li key={round.id}>round 分支：{round.label}</li>)}
        </ul>
        <svg data-testid="relationship-graph" viewBox={`0 0 360 ${Math.max(80, 30 + (tasks.length + rounds.length) * 32)}`} width="100%"
          role="img" aria-label="任务主干与 round 分支关系图">
          {tasks.map((task, index) => <circle key={task.id} cx="40" cy={25 + index * 32} r="12" fill="#244a72" />)}
          {rounds.map((round, index) => <circle key={round.id} cx="280" cy={25 + index * 32} r="12" fill="#7a9ab5" />)}
          {state.graph?.edges.map((edge) => {
            const from = tasks.findIndex((task) => task.id === edge.from);
            const to = rounds.findIndex((round) => round.id === edge.to);
            return from >= 0 && to >= 0 ? <line key={`${edge.from}-${edge.to}`} x1="52" y1={25 + from * 32}
              x2="268" y2={25 + to * 32} stroke="#5b7896" strokeWidth="2" /> : null;
          })}
        </svg>
        <input aria-label="task-title" disabled={isRestoredReadOnly} value={taskTitle} onChange={(event) => setTaskTitle(event.target.value)} placeholder="草稿任务" />
        <button type="button" disabled={isRestoredReadOnly} onClick={() => void onCreateTask(taskTitle).then(() => setTaskTitle(""))}>创建草稿任务</button>
        <select aria-label="round-task" disabled={isRestoredReadOnly} value={roundTask} onChange={(event) => onRoundTask(event.target.value)}>
          <option value="">选择任务</option>{tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select>
        <input aria-label="round-title" disabled={isRestoredReadOnly} value={roundTitle} onChange={(event) => setRoundTitle(event.target.value)} placeholder="round 标题" />
        <button type="button" disabled={isRestoredReadOnly} onClick={() => void onCreateRound(roundTask, roundTitle).then(() => setRoundTitle(""))}>创建 round</button>
      </section>
      <section>
        <h3>本地诊断 Run</h3>
        <p>仅运行产品自带只读诊断，不连接 Agent，不执行用户项目脚本。</p>
        <select aria-label="run-task" disabled={isRestoredReadOnly} value={runTask} onChange={(event) => { onRunTask(event.target.value); onRunRound(""); }}>
          <option value="">选择任务</option>{tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select>
        <select aria-label="run-round" disabled={isRestoredReadOnly} value={runRound} onChange={(event) => onRunRound(event.target.value)}>
          <option value="">选择 round</option>
          {rounds.filter((round) => state.graph?.edges.some((edge) => edge.from === runTask && edge.to === round.id))
            .map((round) => <option key={round.id} value={round.id}>{round.label}</option>)}
        </select>
        {unknown && (
          <label><input type="checkbox" disabled={isRestoredReadOnly} aria-label="acknowledge-unknown"
            checked={Boolean(ack)} onChange={(event) => onAck(event.target.checked ? unknown.id : "")} />
            保留未知结果并开始新诊断</label>
        )}
        <button type="button" disabled={isRestoredReadOnly} onClick={() => { if (runTask && runRound) void onStartRun(runTask, runRound, ack || undefined); }}>启动本地诊断</button>
        <ul>{state.runs?.map((run) => (
          <li key={run.id}>
            <button type="button" onClick={() => onSelectRun(run.id)}>{run.id.slice(0, 8)}</button> {run.state} · exit {run.exitCode ?? "null"} · {run.endReason ?? "pending"}{run.materialsCleaned ? ` · ${run.cleanupNote ?? "原运行材料已清理"}` : ""}
            {!["succeeded", "failed", "cancelled", "timed_out"].includes(run.state) &&
              <button type="button" disabled={isRestoredReadOnly} onClick={() => void onCancelRun(run.id)}>取消</button>}
          </li>
        ))}</ul>
      </section>
      <section>
        <h3>执行队列</h3>
        <p>严格 FIFO 持久化队列，仅通过显式操作启动下一项，不自动启动。</p>
        <select aria-label="queue-task" value={queueTask} onChange={(event) => onQueueTask(event.target.value)}>
          <option value="">选择队列任务</option>
          {tasks.map((task) => <option key={task.id} value={task.id}>{task.title} ({task.id})</option>)}
        </select>
        <select aria-label="queue-round" value={queueRound} onChange={(event) => onQueueRound(event.target.value)}>
          <option value="">选择队列轮次</option>
          {rounds.map((round) => <option key={round.id} value={round.id}>{round.label} ({round.id})</option>)}
        </select>
        <div className="button-row">
          <button
            type="button"
            disabled={isRestoredReadOnly || queueBusy || !queueTask || !queueRound}
            onClick={() => void onEnqueueJob(queueTask, queueRound)}
          >
            加入执行队列
          </button>
          <button
            type="button"
            disabled={isRestoredReadOnly || queueBusy || !hasQueuedJob}
            onClick={() => void onStartNextQueue()}
          >
            执行下一项
          </button>
        </div>
        {queueStatus && <div className="status-box" role="status">{queueStatus}</div>}
        <ul>
          {(state.queue ?? []).map((job) => {
            const acked = Boolean(job.unknownAcknowledged || state.queueAcknowledgedIds?.includes(job.id));
            return (
              <li key={job.id} data-testid="queue-job">
                <span>
                  #{job.sequence} · {job.backend} · {job.taskId}/{job.roundId} · {job.state}
                  {job.agentRequestId ? ` · req:${job.agentRequestId.slice(0, 8)}` : ""}
                  {job.errorCode ? ` · ${job.errorCode}` : ""}
                  {acked ? " · 已确认未知结果" : ""}
                </span>
                {job.runId && (
                  <button type="button" onClick={() => onSelectRun(job.runId!)}>
                    查看运行 {job.runId.slice(0, 8)}
                  </button>
                )}
                {(job.state === "queued" || job.state === "starting" || job.state === "running") && (
                  <button
                    type="button"
                    disabled={isRestoredReadOnly || queueBusy}
                    onClick={() => void onCancelQueueJob(job.id)}
                  >
                    取消队列任务
                  </button>
                )}
                {(job.state === "starting" || job.state === "running") && (
                  <button
                    type="button"
                    disabled={isRestoredReadOnly || queueBusy}
                    onClick={() => void onRecoverQueueJob(job.id)}
                  >
                    恢复队列任务
                  </button>
                )}
                {job.state === "interrupted_unknown" && !acked && (
                  <button
                    type="button"
                    disabled={isRestoredReadOnly || queueBusy}
                    onClick={() => void onAcknowledgeQueueJob(job.id)}
                  >
                    确认未知结果
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </section>
      <section aria-label="codex-integration">
        <h3>Codex 集成（app-server）</h3>
        <div className="status-box" role="status" aria-label="codex-connection-status">
          <div>
            状态：{providerStatusLabel(state.codexStatus?.status ?? "unconfigured")}（{state.codexStatus?.status ?? "unconfigured"}）
            {state.codexStatus?.running ? " · 运行中" : ""}
          </div>
          <div>
            版本：{state.codexStatus?.cliVersion ?? "未检测"} · 适配器：{state.codexStatus?.backendVersion ?? "unconfigured"} · 模型：{state.codexStatus?.model ?? "未设置"}
          </div>
          {state.codexStatus?.checkedAt && <div className="meta">最近检查：{state.codexStatus.checkedAt}</div>}
          {state.codexStatus?.reason && <div className="meta">说明：{state.codexStatus.reason}</div>}
        </div>
        <div className="button-row">
          <button type="button" disabled={isRestoredReadOnly || codexBusy} onClick={() => void onCheckCodex()}>
            检查 Codex 连接
          </button>
        </div>
        <select aria-label="codex-task" disabled={isRestoredReadOnly} value={codexTask} onChange={(event) => setCodexTask(event.target.value)}>
          <option value="">选择 Codex 任务</option>
          {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select>
        <select aria-label="codex-round" disabled={isRestoredReadOnly} value={codexRound} onChange={(event) => setCodexRound(event.target.value)}>
          <option value="">选择 Codex 轮次</option>
          {rounds.map((round) => <option key={round.id} value={round.id}>{round.label}</option>)}
        </select>
        <select
          aria-label="codex-role"
          disabled={isRestoredReadOnly}
          value={codexRole}
          onChange={(event) => {
            setCodexRole(event.target.value);
            setCodexSession("");
          }}
        >
          <option value="">选择 Codex 角色</option>
          {selectableCodexRoles.map((role) => (
            <option key={role.id} value={role.id}>
              {role.name} ({role.kind} · {role.agentConfig})
            </option>
          ))}
        </select>
        <select
          aria-label="codex-candidate"
          disabled={isRestoredReadOnly}
          value={codexCandidate}
          onChange={(event) => {
            setCodexCandidate(event.target.value);
            setCodexSession("");
          }}
        >
          <option value="">选择候选工作区</option>
          {candidates.map((candidate) => (
            <option key={candidate.candidateId} value={candidate.candidateId}>
              {candidate.candidateId.slice(0, 8)} · {candidate.state}
            </option>
          ))}
        </select>
        <select
          aria-label="codex-session"
          disabled={isRestoredReadOnly}
          value={codexSession}
          onChange={(event) => setCodexSession(event.target.value)}
        >
          <option value="">新建线程（thread/start）</option>
          {activeAgentSessions.map((session) => (
            <option key={session.id} value={session.id}>
              继续会话 {session.id.slice(0, 8)} · {session.threadId}
            </option>
          ))}
        </select>
        <input
          aria-label="codex-model"
          disabled={isRestoredReadOnly}
          value={codexModel}
          onChange={(event) => setCodexModel(event.target.value)}
          placeholder={state.codexStatus?.model ? `模型（默认 ${state.codexStatus.model}）` : "模型名称"}
        />
        <textarea
          aria-label="codex-prompt"
          disabled={isRestoredReadOnly}
          value={codexPrompt}
          onChange={(event) => setCodexPrompt(event.target.value)}
          placeholder="输入 Codex 任务提示词"
          rows={3}
        />
        <div className="button-row">
          <button
            type="button"
            disabled={isRestoredReadOnly || codexBusy}
            onClick={() => void onSubmitCodexTask({
              taskId: codexTask,
              roundId: codexRound,
              roleId: codexRole,
              candidateId: codexCandidate,
              sessionId: codexSession || null,
              model: effectiveCodexModel,
              prompt: codexPrompt,
            }).then(() => setCodexPrompt(""))}
          >
            提交 Codex 任务
          </button>
          <button type="button" disabled={isRestoredReadOnly || codexBusy || !hasQueuedJob} onClick={() => void onStartNextQueue()}>
            启动 Codex 下一项
          </button>
        </div>
        {codexStatusMessage && <p role="status" className="meta">{codexStatusMessage}</p>}
        <h4>角色线程会话</h4>
        <ul>
          {(state.agentSessions ?? []).map((session) => {
            const roleNameText = state.roles?.find((role) => role.id === session.roleId)?.name ?? session.roleId.slice(0, 8);
            return (
              <li key={session.id}>
                <span>
                  会话 {session.id.slice(0, 8)} · {roleNameText} · 候选 {session.candidateId.slice(0, 8)} · 线程 {session.threadId} · {session.status}
                </span>
                {session.status === "active" && (
                  <button
                    type="button"
                    disabled={isRestoredReadOnly || codexBusy}
                    onClick={() => void onCloseAgentSession(session.id)}
                  >
                    结束会话
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        <h4>工具审批记录</h4>
        <ul>
          {(state.agentApprovals ?? []).map((approval) => (
            <li key={approval.id}>
              <span>
                [{approval.kind}] {approval.state}
                {approval.decision ? ` (${approval.decision})` : ""} · thread {approval.threadId} · turn {approval.turnId} · attempt {approval.attempt} · {JSON.stringify(approval.payload)}
              </span>
              {approval.state === "pending" && (
                <div className="button-row">
                  {approval.kind !== "permissions" && (
                    <button
                      type="button"
                      disabled={isRestoredReadOnly || codexBusy}
                      onClick={() => void onDecideApproval(approval, "accept")}
                    >
                      允许一次
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isRestoredReadOnly || codexBusy}
                    onClick={() => void onDecideApproval(approval, "decline")}
                  >
                    {approval.kind === "permissions" ? "拒绝扩权" : "拒绝继续"}
                  </button>
                  <button
                    type="button"
                    disabled={isRestoredReadOnly || codexBusy}
                    onClick={() => void onDecideApproval(approval, "cancel")}
                  >
                    拒绝并中止
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h3>空间管理</h3>
        <div className="button-row">
          <button type="button" disabled={spaceBusy} onClick={() => void onRefreshSpace()}>
            刷新空间统计
          </button>
        </div>
        {spaceSnapshot && (
          <div className="meta">
            已登记逻辑字节：{spaceSnapshot.totals.registeredPathBytes} · 引用字节：{spaceSnapshot.totals.logicalReferencedBytes} · 实际占用：{spaceSnapshot.totals.allocatedBytes ?? "未测量"}
          </div>
        )}
        <ul className="space-resource-list">
          {(spaceSnapshot?.entries ?? []).map((entry) => (
            <li key={entry.resourceId} className="space-resource-item">
              <label className="space-check-label">
                <input
                  type="checkbox"
                  aria-label={`清理资源 ${entry.resourceId}`}
                  disabled={isRestoredReadOnly || spaceBusy || entry.presence === "cleaned"}
                  checked={spaceSelectedIds.includes(entry.resourceId)}
                  onChange={() => onToggleSpaceResource(entry.resourceId)}
                />
                <span>{entry.path}</span>
              </label>
              <div className="meta">
                ID {entry.resourceId} · {entry.kind} · {entry.presence} · {entry.logicalBytes ?? "未知"} bytes · {entry.reasons.join(", ") || "ready"}
              </div>
              {entry.consumers.filter((c) => c.state === "active").length > 0 && (
                <div className="button-row">
                  {entry.consumers
                    .filter((c) => c.state === "active")
                    .map((consumer) => (
                      <button
                        key={consumer.consumerId}
                        type="button"
                        className="secondary-btn"
                        disabled={isRestoredReadOnly || spaceBusy}
                        onClick={() =>
                          void onReleaseConsumer(
                            entry.resourceId,
                            consumer.consumerId,
                            spaceSnapshot?.roundVersions?.[consumer.roundId] ?? 1,
                          )
                        }
                      >
                        释放引用 {consumer.consumerId}
                      </button>
                    ))}
                </div>
              )}
            </li>
          ))}
        </ul>
        <div className="button-row">
          <button
            type="button"
            disabled={isRestoredReadOnly || spaceBusy || spaceSelectedIds.length === 0}
            onClick={() => void onPlanSpaceCleanup()}
          >
            生成清理计划
          </button>
          <button
            type="button"
            disabled={isRestoredReadOnly || spaceBusy || !spacePlan || spacePlan.status !== "ready"}
            onClick={() => void onExecuteSpaceCleanup()}
          >
            确认清理
          </button>
          <button
            type="button"
            className="secondary-btn"
            disabled={isRestoredReadOnly || spaceBusy || !spaceRecovery.activeLocator || Boolean(spaceRecovery.malformedError)}
            onClick={() => void onRecoverSpaceCleanup()}
          >
            继续清理
          </button>
        </div>
        {spaceRecovery.requiresSelection && (
          <div className="field-row">
            <label>
              选择待续清理操作
              <select
                aria-label="recovery-operation-select"
                disabled={isRestoredReadOnly || spaceBusy}
                value={selectedRecoveryOpId}
                onChange={(event) => onSelectRecoveryOp(event.target.value)}
              >
                <option value="">请选择待续清理操作</option>
                {spaceRecovery.validOps.map((op) => (
                  <option key={op.operationId} value={op.operationId}>
                    {op.operationId} ({op.status} · {op.planId})
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        <div className="status-box space-result-region" role="region" aria-label="空间管理结果">
          {spaceRecovery.malformedError && (
            <p role="alert" className="error">{spaceRecovery.malformedError}</p>
          )}
          <div>{spaceStatus || "尚无空间操作记录。"}</div>
          {spaceRecovery.activeLocator && !spaceResult && (
            <div>
              可续清理操作：{spaceRecovery.activeLocator.operationId}（状态 {spaceRecovery.activeLocator.status} · 计划 {spaceRecovery.activeLocator.planId}）
            </div>
          )}
          {spacePlan && (
            <div>
              计划 {spacePlan.planId}：{spacePlan.status} · 预计可释放 {spacePlan.cost.logicalReclaimableBytes} bytes
              {spacePlan.blocked.length > 0 && (
                <div>阻塞：{spacePlan.blocked.map((b) => `${b.resourceId}(${b.reasons.join("/")})`).join("；")}</div>
              )}
            </div>
          )}
          {spaceResult ? (
            <div>
              执行结果：{spaceResult.status} · 已清理 {spaceResult.cleanedResourceIds.length} 项 · 已释放 {spaceResult.cost.logicalDeletedBytes} bytes
              {spaceResult.remaining.length > 0 && (
                <div>待续清理：{spaceResult.remaining.map((r) => `${r.resourceId}(${r.nextTrigger})`).join("；")}</div>
              )}
            </div>
          ) : (
            (state.spaceOperations ?? []).map((op) => (
              <div key={op.operationId}>
                操作 {op.operationId}：{op.status === "cleaned" ? "已清理 (cleaned)" : op.status} · 已清理 {op.cleanedResourceIds.length} 项
                {op.remaining.length > 0 && (
                  <div>待续清理：{op.remaining.map((r) => `${r.resourceId}(${r.nextTrigger})`).join("；")}</div>
                )}
              </div>
            ))
          )}
        </div>
      </section>
      <section>
        <h3>备份与恢复</h3>
        <div className="backup-restore-grid">
          <label>
            纳入备份的项目相对路径（每行一条，可选）
            <textarea
              aria-label="backup-include-paths"
              rows={2}
              disabled={isRestoredReadOnly || backupBusy}
              value={locator.backupIncludePaths}
              onChange={(event) => onLocatorChange({ backupIncludePaths: event.target.value })}
              placeholder="例如 docs/guide.md"
            />
          </label>
          <label>
            备份目标目录（绝对路径）
            <input
              aria-label="backup-destination"
              disabled={isRestoredReadOnly || backupBusy}
              value={locator.backupDestination}
              onChange={(event) => onLocatorChange({ backupDestination: event.target.value })}
              placeholder="备份输出目录绝对路径"
            />
          </label>
          <label>
            已生成备份目录（绝对路径）
            <input
              aria-label="backup-path"
              disabled={backupBusy}
              value={locator.backupPath}
              onChange={(event) => onLocatorChange({ backupPath: event.target.value })}
              placeholder="backup-... 完整路径"
            />
          </label>
          <label>
            Manifest SHA-256
            <input
              aria-label="backup-manifest-hash"
              disabled={backupBusy}
              value={locator.backupManifestHash}
              onChange={(event) => onLocatorChange({ backupManifestHash: event.target.value })}
              placeholder="64 位小写 hex"
            />
          </label>
          <div className="button-row">
            <button type="button" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onCreateBackup()}>
              创建备份
            </button>
            {Boolean(locator.completedBackupOperationId && locator.completedBackupOperationId === locator.backupOperationId) && (
              <button type="button" className="secondary-btn" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onCreateNewBackup()}>
                创建新备份
              </button>
            )}
            <button type="button" className="secondary-btn" disabled={backupBusy} onClick={() => void onVerifyBackup()}>
              校验备份
            </button>
            <button type="button" className="secondary-btn" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onRecoverBackup()}>
              继续备份
            </button>
          </div>
          {backupStatus && <div className="status-box" role="status">{backupStatus}</div>}

          <label>
            恢复到新目录（不存在的目标绝对路径）
            <input
              aria-label="restore-target"
              disabled={isRestoredReadOnly || backupBusy}
              value={locator.restoreTarget}
              onChange={(event) => onLocatorChange({ restoreTarget: event.target.value })}
              placeholder="恢复目标新目录绝对路径"
            />
          </label>
          <label>
            恢复操作 ID
            <input
              aria-label="restore-operation-id"
              disabled={isRestoredReadOnly || backupBusy}
              value={locator.restoreOperationId}
              onChange={(event) => onLocatorChange({ restoreOperationId: event.target.value })}
              placeholder="restore operation id"
            />
          </label>
          <div className="button-row">
            <button type="button" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onCreateRestore()}>
              恢复到新目录
            </button>
            <button type="button" className="secondary-btn" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onRecoverRestore()}>
              继续恢复
            </button>
            <button type="button" disabled={isRestoredReadOnly || backupBusy || !restoredTargetAvailable} onClick={() => void onOpenRestored()}>
              打开恢复副本
            </button>
            <button type="button" className="secondary-btn" disabled={!isRestoredReadOnly || backupBusy || !originalRootAvailable} onClick={() => void onReturnOriginal()}>
              返回原工作区
            </button>
          </div>
          {restoreStatus && <div className="status-box" role="status">{restoreStatus}</div>}
        </div>
      </section>
    </aside>
  );
}
