import { useEffect, useRef, useState } from "react";
import type { ContextDeliveryProjectionItem } from "../App.tsx";
import { isDesktopPlatform, pickNativeDirectory } from "../platform.ts";
import type { PlanSummary } from "./PlanCard.tsx";
import { developmentClosureLabel, developmentStateLabel, type DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import { TaskFlow, type LoadedRoundSummary, type TaskFlowGraph } from "./TaskFlow.tsx";

export interface CollaborationConfigSummary {
  projectId: string;
  revision: number;
  implementationRoleId: string | null;
  reviewRoleId: string | null;
  discussionRoleId: string | null;
  backendConfigVersion: string;
  updatedAt: string;
}

export interface DiscussionStepSummary {
  id: string;
  stepIndex: number;
  roleId: string;
  roleKind: string;
  state: string;
  resultMessageId: string | null;
  errorMessage: string | null;
}

export interface DiscussionSummary {
  id: string;
  revision: number;
  triggerMessageId: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  participantRoleIds: string[];
  visibility: string[];
  maxTurns: number;
  reservedTurns: number;
  completedTurns: number;
  state: string;
  blockedReason: string | null;
  lastError: string | null;
  steps?: DiscussionStepSummary[];
}

export interface KnowledgeSummary {
  id: string;
  version: number;
  text: string;
  visibility: string[];
  status: "draft" | "confirmed" | "invalidated";
  invalidatedReason: string | null;
}

export interface BackendCapabilityItem {
  id: string;
  label: string;
  available: boolean;
  entryVersion: string | null;
  credentialConfigured?: boolean;
  reason?: string;
  providers: Array<{
    id: string;
    models: Array<{
      id: string;
      efforts: string[];
      defaultEffort: string | null;
      verified: boolean;
    }>;
  }>;
}

export type ModelApiCredentialSource = "desktop-encrypted" | "runtime" | "env" | "none";

export interface ModelApiCredentialView {
  configured: boolean;
  source: ModelApiCredentialSource;
  maskedKey: string | null;
  baseUrl: string | null;
}

export interface BackendProbeResultItem {
  ok: boolean;
  status: "ready" | "unconfigured" | "auth_error" | "error";
  httpStatus?: number;
  latencyMs: number;
  modelsCount?: number;
  sampleModels?: string[];
  reason?: string;
}

interface Role {
  id: string;
  name: string;
  kind: string;
  agentConfig: string;
  backend?: string;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  configVersion?: number;
  configValid?: boolean;
  configReason?: string | null;
  providerStatus: string;
}
interface Task { id: string; title: string; state: string; synthetic: boolean }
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
  inputHashes?: Array<{ path: string; hash: string }>;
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

export interface MemberRuntimeEntrySummary {
  projectId: string;
  roleId: string;
  roleName: string;
  roleKind: string;
  backend: string;
  provider: string | null;
  model: string | null;
  effort: string | null;
  memberConfigVersion: number;
  memberConfigFingerprint: string | null;
  generation: number;
  discussionScopeId: string | null;
  discussionCandidateId: string | null;
  nativeSessionId: string | null;
  nativeThreadId: string | null;
  status:
    | "unprepared"
    | "preparing"
    | "ready_without_session"
    | "connected"
    | "blocked"
    | "rebuild_required"
    | "unknown"
    | "closed";
  reason: string | null;
  revision: number;
  lastCheckedAt: string | null;
  updatedAt: string | null;
  availableActions: Array<"prepare" | "rebuild">;
  inFlight: boolean;
  hasUnknown: boolean;
}

export interface MemberRuntimeSnapshotSummary {
  projectId: string;
  workspaceMode: "read-write" | "restored-read-only";
  configRevision: number;
  discussionScope: {
    id: string;
    containerKind: "system_project_discussion";
    taskId: string;
    roundId: string;
    candidateId: string;
    status: "active" | "closed";
  } | null;
  members: MemberRuntimeEntrySummary[];
}

export function memberRuntimeStatusLabel(entry?: MemberRuntimeEntrySummary | null): string {
  if (!entry) return "待准备";
  switch (entry.status) {
    case "unprepared":
      return "待准备";
    case "preparing":
      return "准备中";
    case "ready_without_session":
      return "可对话·首次消息建会话";
    case "connected":
      return entry.nativeSessionId && entry.nativeThreadId ? "已连接" : "需要重建";
    case "blocked":
      return "受阻";
    case "rebuild_required":
      return "需要重建";
    case "unknown":
      return "结果待确认";
    case "closed":
      return "已关闭";
    default:
      return entry.status;
  }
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

function roleKindLabel(kind?: string): string {
  if (kind === "implementation") return "实施";
  if (kind === "review") return "审核";
  if (kind === "discussion") return "讨论";
  return kind ?? "成员";
}

function resolveRoleName(roles: readonly Role[] | undefined, roleId: string | null | undefined, emptyLabel = "未选择"): string {
  if (!roleId) return emptyLabel;
  const found = roles?.find((r) => r.id === roleId);
  return found?.name ? found.name : `未知成员#${roleId.slice(0, 6)}`;
}

function queueStateLabel(state: string): string {
  switch (state) {
    case "queued":
      return "排队中";
    case "starting":
      return "启动中";
    case "running":
      return "执行中";
    case "succeeded":
      return "已完成";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已取消";
    case "interrupted_unknown":
      return "中断未知（需确认）";
    default:
      return state;
  }
}

function formatReadableBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return "未测量";
  if (bytes === 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function resourcePresenceLabel(presence: string): string {
  switch (presence) {
    case "present":
      return "保留中";
    case "cleaned":
      return "已清理";
    case "missing":
      return "文件缺失";
    default:
      return presence;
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
  backupRecoveryRequired?: boolean;
  restoreRecoveryRequired?: boolean;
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

function credentialSourceLabel(source: ModelApiCredentialSource): string {
  switch (source) {
    case "desktop-encrypted":
      return "桌面端加密保存";
    case "runtime":
      return "本次会话";
    case "env":
      return "环境变量";
    default:
      return "未配置";
  }
}

function probeStatusLabel(status: BackendProbeResultItem["status"]): string {
  switch (status) {
    case "ready":
      return "可连接";
    case "auth_error":
      return "鉴权失败";
    case "unconfigured":
      return "未配置";
    default:
      return "连接失败";
  }
}

function probeStatusTone(status: BackendProbeResultItem["status"]): string {
  if (status === "ready") return "ok";
  if (status === "unconfigured") return "muted";
  return "err";
}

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
  workspace?: { projectId: string; name?: string; dataPath?: string };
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
  graph?: TaskFlowGraph;
  spaceOperations?: PersistedSpaceOperation[];
  developmentRounds?: DevelopmentRoundSummary[];
  collaboration?: {
    config: CollaborationConfigSummary;
    discussions: DiscussionSummary[];
    plans: PlanSummary[];
    knowledge: KnowledgeSummary[];
    developmentRounds?: DevelopmentRoundSummary[];
  };
}

export type SettingsTabId = "members" | "tasks" | "queue" | "storage" | "advanced";

export function GroupSettings({
  state,
  initialTab = "members",
  dockable = false,
  docked = false,
  onToggleDocked,
  hasModalAbove = false,
  showTechnicalDetails = false,
  onShowTechnicalDetails,
  viewer,
  onViewer,
  onAddRole,
  onUpdateRoleConfig,
  backendCapabilities,
  modelCredentials,
  credentialsBusy = false,
  credentialsMessage = "",
  probeResults,
  probeBusy = false,
  onSaveCredential,
  onClearCredential,
  onProbeBackends,
  onCreateTask,
  onCreateRound,
  onStartRun,
  onCancelRun,
  onSelectRun,
  onClose,
  selectedTaskId,
  selectedRoundId,
  onSelectTask,
  onSelectRound,
  onFetchRoundSummary,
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
  collabBusy,
  collabStatusMessage,
  contextDeliveries,
  memberRuntime,
  onPrepareMembers,
  onRebuildMember,
  onSaveCollabConfig,
  onCreateDiscussion,
  onStartDiscussion,
  onResumeDiscussion,
  onCancelDiscussion,
  onCreatePlan,
  onReviewPlan,
  onCreateKnowledge,
  onConfirmKnowledge,
  onInvalidateKnowledge,
  onCloseDevelopmentRound,
  onRecoverDevelopmentRoundClosure,
}: {
  state: State;
  initialTab?: SettingsTabId;
  dockable?: boolean;
  docked?: boolean;
  onToggleDocked?: () => void;
  hasModalAbove?: boolean;
  showTechnicalDetails?: boolean;
  onShowTechnicalDetails?: (value: boolean) => void;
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
  onAddRole: (name: string, kind: string, agent: string, model?: string, effort?: string) => Promise<void>;
  onUpdateRoleConfig?: (roleId: string, config: { backend: string; provider?: string | null; model?: string | null; effort?: string | null }) => Promise<void>;
  backendCapabilities?: BackendCapabilityItem[];
  modelCredentials?: Record<"openai-api" | "deepseek-api", ModelApiCredentialView> | null;
  credentialsBusy?: boolean;
  credentialsMessage?: string;
  probeResults?: Record<string, BackendProbeResultItem>;
  probeBusy?: boolean;
  onSaveCredential?: (input: {
    backend: "openai-api" | "deepseek-api";
    apiKey?: string;
    baseUrl?: string | null;
  }) => Promise<boolean>;
  onClearCredential?: (backend: "openai-api" | "deepseek-api") => Promise<void>;
  onProbeBackends?: (
    backend?: "all" | "codex-app-server" | "deepseek-harness" | "agy" | "openai-api" | "deepseek-api",
  ) => Promise<void>;
  onCreateTask: (title: string, dependsOnTaskIds?: string[]) => Promise<void>;
  onCreateRound: (taskId: string, title: string) => Promise<void>;
  selectedTaskId: string;
  selectedRoundId: string;
  onSelectTask: (taskId: string) => void;
  onSelectRound: (roundId: string) => void;
  onFetchRoundSummary: (roundId: string) => Promise<LoadedRoundSummary>;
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
  onDecideApproval: (approval: AgentApprovalSummary, decision: "accept" | "decline" | "cancel") => Promise<void>;
  onCloseAgentSession: (sessionId: string) => Promise<void>;
  collabBusy: boolean;
  collabStatusMessage: string;
  contextDeliveries?: { available: boolean; items: ContextDeliveryProjectionItem[] };
  memberRuntime?: MemberRuntimeSnapshotSummary | null;
  onPrepareMembers?: () => Promise<void>;
  onRebuildMember?: (input: {
    roleId: string;
    expectedGeneration: number;
    expectedConfigVersion: number;
  }) => Promise<void>;
  onSaveCollabConfig: (input: {
    implementationRoleId: string;
    reviewRoleId: string;
    discussionRoleId: string | null;
  }) => Promise<void>;
  onCreateDiscussion: (input: {
    taskId: string;
    roundId: string;
    candidateId: string;
    participantRoleIds: string[];
    maxTurns: number;
    body: string;
  }) => Promise<void>;
  onStartDiscussion: (disc: DiscussionSummary) => Promise<void>;
  onResumeDiscussion: (disc: DiscussionSummary, rebuildSession: boolean) => Promise<void>;
  onCancelDiscussion: (disc: DiscussionSummary) => Promise<void>;
  onCreatePlan: (input: {
    taskId: string;
    roundId: string;
    candidateId: string;
    title: string;
    body: string;
    paths: string[];
    acceptance: string[];
  }) => Promise<void>;
  onReviewPlan: (plan: PlanSummary) => Promise<void>;
  onCreateKnowledge: (text: string) => Promise<void>;
  onConfirmKnowledge: (item: KnowledgeSummary) => Promise<void>;
  onInvalidateKnowledge: (item: KnowledgeSummary, reason: string) => Promise<void>;
  onCloseDevelopmentRound?: (round: DevelopmentRoundSummary) => Promise<void>;
  onRecoverDevelopmentRoundClosure?: (round: DevelopmentRoundSummary) => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const [roleName, setRoleName] = useState("");
  const [roleKind, setRoleKind] = useState("implementation");
  const [roleAgent, setRoleAgent] = useState("none");
  const [roleModel, setRoleModel] = useState("");
  const [roleEffort, setRoleEffort] = useState("medium");
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [editAgent, setEditAgent] = useState("none");
  const [editModel, setEditModel] = useState("");
  const [editEffort, setEditEffort] = useState("low");

  const [taskTitle, setTaskTitle] = useState("");
  const [taskDependsOn, setTaskDependsOn] = useState<string[]>([]);
  const [roundTitle, setRoundTitle] = useState("");
  const [codexTask, setCodexTask] = useState("");
  const [codexRound, setCodexRound] = useState("");
  const [codexRole, setCodexRole] = useState("");
  const [codexCandidate, setCodexCandidate] = useState("");
  const [codexSession, setCodexSession] = useState("");
  const [codexModel, setCodexModel] = useState("");
  const [codexPrompt, setCodexPrompt] = useState("");
  const [cfgImplRole, setCfgImplRole] = useState(state.collaboration?.config.implementationRoleId ?? "");
  const [cfgReviewRole, setCfgReviewRole] = useState(state.collaboration?.config.reviewRoleId ?? "");
  const [cfgDiscRole, setCfgDiscRole] = useState(state.collaboration?.config.discussionRoleId ?? "");
  const [discTask, setDiscTask] = useState("");
  const [discRound, setDiscRound] = useState("");
  const [discCandidate, setDiscCandidate] = useState("");
  const [discRole1, setDiscRole1] = useState("");
  const [discRole2, setDiscRole2] = useState("");
  const [discMaxTurns, setDiscMaxTurns] = useState("2");
  const [discPrompt, setDiscPrompt] = useState("");
  const [planTitle, setPlanTitle] = useState("");
  const [planBody, setPlanBody] = useState("");
  const [planPaths, setPlanPaths] = useState("");
  const [planAcceptance, setPlanAcceptance] = useState("");
  const [knText, setKnText] = useState("");
  const [openAiKeyInput, setOpenAiKeyInput] = useState("");
  const [openAiBaseUrlInput, setOpenAiBaseUrlInput] = useState("");
  const [deepSeekKeyInput, setDeepSeekKeyInput] = useState("");
  const [deepSeekBaseUrlInput, setDeepSeekBaseUrlInput] = useState("");
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const desktop = isDesktopPlatform();

  useEffect(() => {
    setOpenAiBaseUrlInput(modelCredentials?.["openai-api"]?.baseUrl ?? "");
    setDeepSeekBaseUrlInput(modelCredentials?.["deepseek-api"]?.baseUrl ?? "");
  }, [modelCredentials?.["openai-api"]?.baseUrl, modelCredentials?.["deepseek-api"]?.baseUrl]);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const effectiveCapabilities: BackendCapabilityItem[] =
    backendCapabilities && backendCapabilities.length > 0
      ? backendCapabilities
      : [
          {
            id: "codex-app-server",
            label: "Codex App Server",
            available: true,
            entryVersion: null,
            providers: [
              {
                id: "openai",
                models: [{ id: "gpt-5.3-codex", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", verified: true }],
              },
            ],
          },
          {
            id: "deepseek-harness",
            label: "DeepSeek Harness (Restricted)",
            available: true,
            entryVersion: null,
            providers: [
              {
                id: "deepseek-official",
                models: [{ id: "deepseek-v4-flash", efforts: ["low", "high"], defaultEffort: "low", verified: true }],
              },
            ],
          },
          {
            id: "agy",
            label: "Antigravity (AGY)",
            available: false,
            entryVersion: null,
            reason: "未在宿主 PATH 中发现日常安装的 agy.exe；请在群设置中手动指定 agy.exe 绝对路径",
            providers: [],
          },
        ];

  const selectableCapabilities = effectiveCapabilities;

  const resolveBackendOptions = (backendId: string, modelId?: string) => {
    const cap = effectiveCapabilities.find((b) => b.id === backendId);
    const provider = cap?.providers[0];
    const verifiedModels = (provider?.models ?? []).filter((m) => m.verified);
    const selectedModel = verifiedModels.find((m) => m.id === modelId) ?? verifiedModels[0];
    return {
      cap,
      providerId: provider?.id ?? null,
      models: verifiedModels,
      selectedModel,
      efforts: selectedModel?.efforts ?? [],
      defaultEffort: selectedModel?.defaultEffort ?? selectedModel?.efforts[0] ?? "",
    };
  };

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
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.defaultPrevented || hasModalAbove || document.querySelector("dialog[open]")) {
          return;
        }
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, hasModalAbove]);

  const handlePickNativePath = async (purpose: "backup" | "restore") => {
    const picked = await pickNativeDirectory(purpose);
    if (picked.ok && !picked.cancelled && picked.path) {
      if (purpose === "backup") {
        onLocatorChange({ backupDestination: picked.path });
      } else {
        onLocatorChange({ restoreTarget: picked.path });
      }
    }
  };

  const canShowDockToggle = dockable && Boolean(onToggleDocked) && (activeTab === "tasks" || activeTab === "members");
  const isDockedPanel = docked && (activeTab === "tasks" || activeTab === "members");

  const panel = (
    <aside
      className={`settings settings-panel ${isDockedPanel ? "settings-docked" : ""}`}
      role="dialog"
      aria-modal={isDockedPanel ? undefined : true}
      aria-label="group-settings"
    >
      <header className="settings-head">
        <div>
          <h2>{activeTab === "members" ? "成员" : activeTab === "tasks" ? "任务" : "设置"}</h2>

        </div>
        <div className="btn-row">
          {viewer !== "owner" && <span className="tag info" aria-label="settings-viewer-badge">
            {`角色视角：${resolveRoleName(state.roles, viewer)}`}
          </span>}
          {canShowDockToggle && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={onToggleDocked}
              aria-pressed={isDockedPanel}
              title={isDockedPanel ? "切换为宽屏覆盖抽屉" : "停靠在右侧与聊天并排查看"}
            >
              {isDockedPanel ? "宽屏抽屉" : "停靠侧栏"}
            </button>
          )}
          <button ref={closeBtnRef} type="button" className="btn btn-soft" onClick={onClose}>
            关闭 (Esc)
          </button>
        </div>
      </header>

        {activeTab !== "members" && activeTab !== "tasks" && <nav className="settings-tabs" role="tablist" aria-label="应用设置分区">
          {(
            [
              ["storage", "数据管理"],
              ["queue", "执行与恢复"],
              ["advanced", "开发者工具"],
            ] as Array<[SettingsTabId, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              className={`stab ${activeTab === id ? "active" : ""}`}
              onClick={() => setActiveTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>}

        <div className="settings-body">
          {isRestoredReadOnly && (
            <div className="status-box" role="status">
              <strong>当前为恢复副本（只读模式）</strong>

              {state.restoreInfo?.sourceRoot && <div>原工作区: {state.restoreInfo.sourceRoot}</div>}
            </div>
          )}

          {activeTab === "members" && (
            <>
              {(state.agentApprovals ?? []).some((a) => a.state === "pending") && (
                <section className="soft-card approval-alert-card" aria-label="待审批操作">
                  <div className="row-between">
                    <h3>待你审批的操作</h3>
                    <span className="tag warn">
                      {(state.agentApprovals ?? []).filter((a) => a.state === "pending").length} 项待处理
                    </span>
                  </div>
                  <ul className="space-resource-list">
                    {(state.agentApprovals ?? [])
                      .filter((a) => a.state === "pending")
                      .map((approval) => {
                        const approvalRoleName = resolveRoleName(state.roles, approval.roleId);
                        const actionLabel =
                          approval.kind === "command"
                            ? "执行命令"
                            : approval.kind === "file"
                              ? "写入文件"
                              : "扩展权限";
                        return (
                          <li key={approval.id} className="space-resource-item">
                            <div className="row-between">
                              <strong>{approvalRoleName} 请求：{actionLabel}</strong>
                              <span className="tag warn">待审批</span>
                            </div>
                            <details className="sub-fold">
                              <summary>查看技术参数与原始请求</summary>
                              <div className="meta mono" style={{ marginTop: "4px" }}>
                                thread {approval.threadId} · turn {approval.turnId} · attempt {approval.attempt}
                              </div>
                              <div className="meta mono">{JSON.stringify(approval.payload)}</div>
                            </details>
                            <div className="button-row btn-row" style={{ marginTop: "6px" }}>
                              {approval.kind !== "permissions" && (
                                <button
                                  type="button"
                                  className="btn btn-primary"
                                  disabled={isRestoredReadOnly || codexBusy}
                                  onClick={() => void onDecideApproval(approval, "accept")}
                                >
                                  允许一次
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-soft"
                                disabled={isRestoredReadOnly || codexBusy}
                                onClick={() => void onDecideApproval(approval, "decline")}
                              >
                                {approval.kind === "permissions" ? "拒绝扩权" : "拒绝继续"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-soft"
                                disabled={isRestoredReadOnly || codexBusy}
                                onClick={() => void onDecideApproval(approval, "cancel")}
                              >
                                拒绝并中止
                              </button>
                            </div>
                          </li>
                        );
                      })}
                  </ul>
                </section>
              )}

              <section className="soft-card">
                <div className="row-between">
                  <h3>成员与角色</h3>
                  {onPrepareMembers && !isRestoredReadOnly && (
                    <button
                      type="button"
                      className="btn btn-soft"
                      aria-label="prepare-project-members"
                      disabled={collabBusy}
                      onClick={() => void onPrepareMembers()}
                    >
                      准备 / 重新检查成员
                    </button>
                  )}
                </div>
                {memberRuntime?.discussionScope && (
                  <p className="muted" data-testid="project-discussion-scope-note">
                    项目讨论环境已就绪（仅用于只读规划讨论，正式实施与审核使用独立会话）。
                  </p>
                )}
                <ul className="member-card-list">
                  {state.roles?.map((role) => {
                    const isEditing = editingRoleId === role.id;
                    const editOpts = resolveBackendOptions(editAgent, editModel);
                    const backendId = role.backend ?? role.agentConfig;
                    const rt = memberRuntime?.members.find((m) => m.roleId === role.id) ?? null;
                    const rtLabel = memberRuntimeStatusLabel(rt);
                    const statusTone =
                      rt?.status === "connected" || rt?.status === "ready_without_session"
                        ? "ok"
                        : rt?.status === "blocked"
                          ? "err"
                          : rt?.status === "rebuild_required" || rt?.status === "unknown"
                            ? "warn"
                            : "muted";
                    return (
                      <li key={role.id} className="member-card" data-testid={`member-row-${role.id}`}>
                        <div className="member-card-top">
                          <div className="member-card-title">
                            <strong>{role.name}</strong>
                            <span className="role-kind-pill">{roleKindLabel(role.kind)}</span>
                            <span className={`tag ${statusTone}`} data-testid={`member-status-${role.id}`}>
                              {rtLabel}
                            </span>
                          </div>
                          <div className="btn-row">
                            {!isRestoredReadOnly && rt?.availableActions.includes("rebuild") && onRebuildMember && (
                              <button
                                type="button"
                                className="btn btn-soft"
                                aria-label={`rebuild-member-${role.id}`}
                                disabled={collabBusy || rt.inFlight || rt.hasUnknown}
                                onClick={() =>
                                  void onRebuildMember({
                                    roleId: role.id,
                                    expectedGeneration: rt.generation,
                                    expectedConfigVersion: rt.memberConfigVersion,
                                  })
                                }
                              >
                                重建会话
                              </button>
                            )}
                            {!isRestoredReadOnly && rt?.availableActions.includes("prepare") && onPrepareMembers && (
                              <button
                                type="button"
                                className="btn btn-soft"
                                aria-label={`prepare-member-${role.id}`}
                                disabled={collabBusy || rt.inFlight || rt.hasUnknown}
                                onClick={() => void onPrepareMembers()}
                              >
                                重新检查
                              </button>
                            )}
                            {onUpdateRoleConfig && !isRestoredReadOnly && !isEditing && (
                              <button
                                type="button"
                                className="btn btn-soft"
                                aria-label={`edit-role-${role.id}`}
                                onClick={() => {
                                  const curBackend = role.backend ?? role.agentConfig ?? "none";
                                  const opts = resolveBackendOptions(curBackend, role.model ?? undefined);
                                  setEditingRoleId(role.id);
                                  setEditAgent(curBackend);
                                  setEditModel(opts.selectedModel?.id ?? "");
                                  setEditEffort(
                                    role.effort && opts.efforts.includes(role.effort) ? role.effort : opts.defaultEffort,
                                  );
                                }}
                              >
                                编辑配置
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="member-card-sub">
                          <span>
                            {backendId === "none" ? "未连接 Agent" : backendId}
                            {role.model ? ` · ${role.model}${role.effort ? ` / ${role.effort}` : ""}` : ""}
                          </span>
                          {role.configValid === false && (
                            <span className="status-warn"> · 配置失效，待修正{role.configReason ? `（${role.configReason}）` : ""}</span>
                          )}
                          {rt?.reason && rt.status !== "connected" && rt.status !== "ready_without_session" && (
                            <span className="status-warn"> · 原因：{rt.reason}</span>
                          )}
                        </div>

                        <details className="sub-fold">
                          <summary>技术详情</summary>
                          <div className="meta mono" style={{ marginTop: "4px" }}>
                            角色 ID：{role.id} · 配置版本 v{role.configVersion ?? 1}
                            {rt?.nativeSessionId && rt.nativeThreadId
                              ? ` · 原生会话 ${rt.nativeSessionId} · 线程 ${rt.nativeThreadId}`
                              : ""}
                          </div>
                        </details>
                        {isEditing && onUpdateRoleConfig && (
                          <div className="role-edit-row">
                            <select
                              aria-label={`edit-role-agent-${role.id}`}
                              value={editAgent}
                              onChange={(event) => {
                                const next = event.target.value;
                                const opts = resolveBackendOptions(next);
                                setEditAgent(next);
                                setEditModel(opts.selectedModel?.id ?? "");
                                setEditEffort(opts.defaultEffort);
                              }}
                            >
                              <option value="none">未连接 Agent</option>
                              {selectableCapabilities.map((cap) => (
                                <option key={cap.id} value={cap.id} disabled={!cap.available}>
                                  {cap.available
                                    ? cap.credentialConfigured === false
                                      ? `${cap.label}（未配置 API Key）`
                                      : cap.label
                                    : `${cap.label}（不可用）`}
                                </option>
                              ))}
                            </select>
                            {editAgent !== "none" && editOpts.models.length > 0 && (
                              <>
                                <select
                                  aria-label={`edit-role-model-${role.id}`}
                                  value={editModel}
                                  onChange={(event) => {
                                    const nextModel = event.target.value;
                                    const opts = resolveBackendOptions(editAgent, nextModel);
                                    setEditModel(nextModel);
                                    setEditEffort(opts.defaultEffort);
                                  }}
                                >
                                  {editOpts.models.map((m) => (
                                    <option key={m.id} value={m.id}>{m.id}</option>
                                  ))}
                                </select>
                                <select
                                  aria-label={`edit-role-effort-${role.id}`}
                                  value={editEffort}
                                  onChange={(event) => setEditEffort(event.target.value)}
                                >
                                  {editOpts.efforts.length === 0 ? (
                                    <option value="">默认（未指定）</option>
                                  ) : (
                                    editOpts.efforts.map((eff) => (
                                      <option key={eff} value={eff}>{eff}</option>
                                    ))
                                  )}
                                </select>
                              </>
                            )}
                            <button
                              type="button"
                              className="btn btn-primary"
                              aria-label={`save-role-${role.id}`}
                              onClick={() =>
                                void onUpdateRoleConfig(role.id, {
                                  backend: editAgent,
                                  provider: editAgent === "none" ? null : editOpts.providerId,
                                  model: editAgent === "none" ? null : (editModel || editOpts.selectedModel?.id || null),
                                  effort: editAgent === "none" ? null : (editEffort || editOpts.defaultEffort || null),
                                }).then(() => setEditingRoleId(null))
                              }
                            >
                              保存配置
                            </button>
                            <button type="button" className="btn btn-soft" onClick={() => setEditingRoleId(null)}>取消</button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>

                <div className="field-grid">
                  <input className="ctrl" aria-label="role-name" disabled={isRestoredReadOnly} value={roleName} onChange={(event) => setRoleName(event.target.value)} placeholder="角色名称" />
                  <select className="ctrl" aria-label="role-kind" disabled={isRestoredReadOnly} value={roleKind} onChange={(event) => setRoleKind(event.target.value)}>
                    <option value="implementation">实施</option>
                    <option value="review">审核</option>
                    <option value="discussion">讨论</option>
                  </select>
                  <select
                    className="ctrl"
                    aria-label="role-agent"
                    disabled={isRestoredReadOnly}
                    value={roleAgent}
                    onChange={(event) => {
                      const next = event.target.value;
                      const opts = resolveBackendOptions(next);
                      setRoleAgent(next);
                      setRoleModel(opts.selectedModel?.id ?? "");
                      setRoleEffort(opts.defaultEffort || "");
                    }}
                  >
                    <option value="none">未连接 Agent</option>
                    {selectableCapabilities.map((cap) => (
                      <option key={cap.id} value={cap.id} disabled={!cap.available}>
                        {cap.available
                          ? cap.credentialConfigured === false
                            ? `${cap.label}（未配置 API Key）`
                            : cap.label
                          : `${cap.label}（不可用）`}
                      </option>
                    ))}
                  </select>
                </div>

                {(() => {
                  const addOpts = resolveBackendOptions(roleAgent, roleModel);
                  if (roleAgent === "none" || addOpts.models.length === 0) return null;
                  const activeEffort = addOpts.efforts.includes(roleEffort) ? roleEffort : addOpts.defaultEffort;
                  return (
                    <div className="field-grid">
                      <select
                        className="ctrl"
                        aria-label="role-model"
                        disabled={isRestoredReadOnly}
                        value={roleModel || addOpts.selectedModel?.id || ""}
                        onChange={(event) => {
                          const nextModel = event.target.value;
                          const nextOpts = resolveBackendOptions(roleAgent, nextModel);
                          setRoleModel(nextModel);
                          setRoleEffort(nextOpts.defaultEffort);
                        }}
                      >
                        {addOpts.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.id === "deepseek-v4-flash" ? `${m.id}（已验证默认）` : m.id}
                          </option>
                        ))}
                      </select>
                      <select
                        className="ctrl"
                        aria-label="role-effort"
                        disabled={isRestoredReadOnly}
                        value={activeEffort}
                        onChange={(event) => setRoleEffort(event.target.value)}
                      >
                        {addOpts.efforts.length === 0 ? (
                          <option value="">默认（未指定）</option>
                        ) : (
                          addOpts.efforts.map((eff) => (
                            <option key={eff} value={eff}>{eff}</option>
                          ))
                        )}
                      </select>
                    </div>
                  );
                })()}

                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={isRestoredReadOnly}
                    onClick={() => {
                      const addOpts = resolveBackendOptions(roleAgent, roleModel);
                      const activeEffort = addOpts.efforts.includes(roleEffort) ? roleEffort : addOpts.defaultEffort;
                      void onAddRole(
                        roleName,
                        roleKind,
                        roleAgent,
                        roleAgent === "none" ? undefined : (roleModel || addOpts.selectedModel?.id || undefined),
                        roleAgent === "none" ? undefined : (activeEffort || undefined),
                      ).then(() => setRoleName(""));
                    }}
                  >
                    添加角色
                  </button>
                </div>
              </section>

              <section className="soft-card" aria-label="collaboration-settings">
                <h3>协作角色组合</h3>
                <div className="meta">
                  实施：{resolveRoleName(state.roles, state.collaboration?.config.implementationRoleId)} · 审核：
                  {resolveRoleName(state.roles, state.collaboration?.config.reviewRoleId)} · 讨论：
                  {resolveRoleName(state.roles, state.collaboration?.config.discussionRoleId, "未安排（可缺席）")}
                </div>
                <details className="sub-fold">
                  <summary>技术详情</summary>
                  <div className="meta mono" style={{ marginTop: "4px" }}>
                    配置版本 rev {state.collaboration?.config.revision ?? 0} · 实施 ID：
                    {state.collaboration?.config.implementationRoleId ?? "无"} · 审核 ID：
                    {state.collaboration?.config.reviewRoleId ?? "无"}
                    {state.collaboration?.config.discussionRoleId
                      ? ` · 讨论 ID：${state.collaboration.config.discussionRoleId}`
                      : ""}
                  </div>
                </details>
                {collabStatusMessage && <div className="status-box" role="status">{collabStatusMessage}</div>}
                <div className="field-grid">
                  <select className="ctrl" aria-label="collab-impl-role" disabled={isRestoredReadOnly || collabBusy} value={cfgImplRole} onChange={(e) => setCfgImplRole(e.target.value)}>
                    <option value="">选择实施角色</option>
                    {(state.roles ?? []).filter((r) => r.kind === "implementation").map((r) => (
                      <option key={r.id} value={r.id}>{r.name}</option>
                    ))}
                  </select>
                  <select className="ctrl" aria-label="collab-review-role" disabled={isRestoredReadOnly || collabBusy} value={cfgReviewRole} onChange={(e) => setCfgReviewRole(e.target.value)}>
                    <option value="">选择审核角色</option>
                    {(state.roles ?? []).filter((r) => r.kind === "review").map((r) => (
                      <option key={r.id} value={r.id}>{r.name}</option>
                    ))}
                  </select>
                  <select className="ctrl" aria-label="collab-discussion-role" disabled={isRestoredReadOnly || collabBusy} value={cfgDiscRole} onChange={(e) => setCfgDiscRole(e.target.value)}>
                    <option value="">（可选）讨论角色</option>
                    {(state.roles ?? []).filter((r) => r.kind === "discussion").map((r) => (
                      <option key={r.id} value={r.id}>{r.name}</option>
                    ))}
                  </select>
                </div>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={isRestoredReadOnly || collabBusy || !cfgImplRole || !cfgReviewRole}
                    onClick={() => void onSaveCollabConfig({
                      implementationRoleId: cfgImplRole,
                      reviewRoleId: cfgReviewRole,
                      discussionRoleId: cfgDiscRole || null,
                    })}
                  >
                    保存协作角色组合
                  </button>
                  <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || codexBusy} onClick={() => void onCheckCodex()}>
                    检查 Codex 连接
                  </button>
                </div>
              </section>

              <section className="soft-card" aria-label="model-credentials-and-probe">
                <div className="row-between">
                  <h3>模型凭据与后端探测</h3>
                  {onProbeBackends && (
                    <button
                      type="button"
                      className="btn btn-soft"
                      aria-label="probe-all-backends"
                      disabled={probeBusy}
                      onClick={() => void onProbeBackends("all")}
                    >
                      {probeBusy ? "探测中…" : "一键探测全部后端"}
                    </button>
                  )}
                </div>
                {credentialsMessage && (
                  <div className="status-box" role="status" data-testid="credentials-status-message">
                    {credentialsMessage}
                  </div>
                )}
                <div className="cred-list">
                  {(
                    [
                      {
                        id: "openai-api" as const,
                        title: "OpenAI API",
                        keyValue: openAiKeyInput,
                        setKeyValue: setOpenAiKeyInput,
                        baseUrlValue: openAiBaseUrlInput,
                        setBaseUrlValue: setOpenAiBaseUrlInput,
                        defaultUrlPlaceholder: "可选 Base URL（默认 https://api.openai.com/v1）",
                      },
                      {
                        id: "deepseek-api" as const,
                        title: "DeepSeek API",
                        keyValue: deepSeekKeyInput,
                        setKeyValue: setDeepSeekKeyInput,
                        baseUrlValue: deepSeekBaseUrlInput,
                        setBaseUrlValue: setDeepSeekBaseUrlInput,
                        defaultUrlPlaceholder: "可选 Base URL（默认 https://api.deepseek.com）",
                      },
                    ]
                  ).map((item) => {
                    const cred = modelCredentials?.[item.id] ?? {
                      configured: false,
                      source: "none" as ModelApiCredentialSource,
                      maskedKey: null,
                      baseUrl: null,
                    };
                    const probe = probeResults?.[item.id];
                    return (
                      <div key={item.id} className="cred-item" data-testid={`credential-card-${item.id}`}>
                        <div className="cred-head">
                          <strong>{item.title}</strong>
                          <div className="btn-row">
                            <span className={`tag ${cred.configured ? "ok" : "muted"}`}>
                              {cred.configured ? `已配置 (${cred.maskedKey ?? "***"})` : "未配置"}
                            </span>
                            <span className="tag info">{credentialSourceLabel(cred.source)}</span>
                          </div>
                        </div>
                        <div className="cred-fields">
                          <input
                            type="password"
                            autoComplete="off"
                            className="ctrl"
                            aria-label={`${item.id}-api-key`}
                            disabled={credentialsBusy}
                            value={item.keyValue}
                            onChange={(e) => item.setKeyValue(e.target.value)}
                            placeholder="输入 API Key（仅加密保存或用于当前会话，不回显明文）"
                          />
                          <input
                            type="url"
                            autoComplete="off"
                            className="ctrl"
                            aria-label={`${item.id}-base-url`}
                            disabled={credentialsBusy}
                            value={item.baseUrlValue}
                            onChange={(e) => item.setBaseUrlValue(e.target.value)}
                            placeholder={item.defaultUrlPlaceholder}
                          />
                        </div>
                        <div className="btn-row">
                          {onSaveCredential && (
                            <button
                              type="button"
                              className="btn btn-primary"
                              aria-label={`save-credential-${item.id}`}
                              disabled={credentialsBusy || (!item.keyValue.trim() && item.baseUrlValue.trim() === (cred.baseUrl ?? ""))}
                              onClick={() => {
                                const trimmedKey = item.keyValue.trim();
                                const trimmedUrl = item.baseUrlValue.trim();
                                void onSaveCredential({
                                  backend: item.id,
                                  ...(trimmedKey ? { apiKey: trimmedKey } : {}),
                                  baseUrl: trimmedUrl || null,
                                }).then((ok) => {
                                  if (ok) item.setKeyValue("");
                                });
                              }}
                            >
                              保存
                            </button>
                          )}
                          {onClearCredential && (
                            <button
                              type="button"
                              className="btn btn-soft"
                              aria-label={`clear-credential-${item.id}`}
                              disabled={credentialsBusy || !cred.configured}
                              onClick={() => void onClearCredential(item.id)}
                            >
                              清除
                            </button>
                          )}
                          {onProbeBackends && (
                            <button
                              type="button"
                              className="btn btn-soft"
                              aria-label={`probe-backend-${item.id}`}
                              disabled={probeBusy}
                              onClick={() => void onProbeBackends(item.id)}
                            >
                              测试连接
                            </button>
                          )}
                        </div>
                        {probe && (
                          <div className="probe-result-line" data-testid={`probe-result-${item.id}`}>
                            <span className={`tag ${probeStatusTone(probe.status)}`}>
                              {probeStatusLabel(probe.status)}
                            </span>
                            <span className="meta">
                              {probe.latencyMs}ms
                              {typeof probe.modelsCount === "number" ? ` · 发现 ${probe.modelsCount} 个模型` : ""}
                              {probe.reason ? ` · ${probe.reason}` : ""}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                {probeResults && Object.keys(probeResults).length > 0 && (
                  <div className="probe-summary-list" data-testid="backend-probe-summary">
                    <div className="meta">最近一次探测结果：</div>
                    {effectiveCapabilities.map((cap) => {
                      const res = probeResults[cap.id];
                      if (!res) return null;
                      return (
                        <div key={cap.id} className="probe-result-line">
                          <strong>{cap.label}</strong>
                          <span className={`tag ${probeStatusTone(res.status)}`}>{probeStatusLabel(res.status)}</span>
                          <span className="meta">
                            {res.latencyMs}ms
                            {typeof res.modelsCount === "number" ? ` · ${res.modelsCount} 个模型` : ""}
                            {res.reason ? ` · ${res.reason}` : ""}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <details className="soft-card soft-fold">
                <summary>高级：连接状态与底层会话</summary>
                <div className="fold-body">
                  {(() => {
                    const agyCap = effectiveCapabilities.find((c) => c.id === "agy");
                    if (!agyCap) return null;
                    return (
                      <div className="meta" data-testid="agy-capability-status">
                        AGY CLI：{agyCap.available ? `可用（${agyCap.entryVersion ?? "unknown"}）` : `不可用（${agyCap.reason ?? "未发现 agy.exe"}）`}
                      </div>
                    );
                  })()}
                  <div className="meta" data-testid="model-api-capability-status">
                    OpenAI API：{modelCredentials?.["openai-api"]?.configured ? `已配置（${modelCredentials["openai-api"].maskedKey ?? "***"}）` : "未配置"} · DeepSeek API：{modelCredentials?.["deepseek-api"]?.configured ? `已配置（${modelCredentials["deepseek-api"].maskedKey ?? "***"}）` : "未配置"}
                  </div>
                  <h4>角色线程会话</h4>
                  <ul>
                    {(state.agentSessions ?? []).length === 0 ? (
                      <li className="meta">暂无活动线程会话</li>
                    ) : (
                      (state.agentSessions ?? []).map((session) => {
                        const roleNameText = resolveRoleName(state.roles, session.roleId);
                        return (
                          <li key={session.id}>
                            <span>
                              会话 {session.id.slice(0, 8)} · {roleNameText} · 候选 {session.candidateId.slice(0, 8)} · 线程 {session.threadId} · {session.status}
                            </span>
                            {session.status === "active" && (
                              <button
                                type="button"
                                className="btn btn-soft"
                                disabled={isRestoredReadOnly || codexBusy}
                                onClick={() => void onCloseAgentSession(session.id)}
                              >
                                结束会话
                              </button>
                            )}
                          </li>
                        );
                      })
                    )}
                  </ul>
                  <h4>历史工具审批记录</h4>
                  <ul>
                    {(state.agentApprovals ?? []).length === 0 ? (
                      <li className="meta">暂无审批记录</li>
                    ) : (
                      (state.agentApprovals ?? []).map((approval) => (
                        <li key={approval.id}>
                          <span>
                            [{approval.kind}] {approval.state}
                            {approval.decision ? ` (${approval.decision})` : ""} · thread {approval.threadId} · turn {approval.turnId} · attempt {approval.attempt} · {JSON.stringify(approval.payload)}
                          </span>
                        </li>
                      ))
                    )}
                  </ul>
                </div>
              </details>
            </>
          )}

          {activeTab === "tasks" && (
            <>
              <section className="soft-card">
                <h3>项目进展</h3>
                <div className="btn-row">
                  <span className="tag muted">任务 {tasks.length}</span>
                  <span className="tag muted">轮次 {rounds.length}</span>
                  <span className="tag muted">运行 {totalRuns}</span>
                  <span className="tag ok">运行成功 {succeeded}</span>
                </div>

              </section>

              <TaskFlow
                projectId={state.workspace?.projectId ?? ""}
                viewer={viewer}
                graph={state.graph}
                selectedTaskId={selectedTaskId}
                selectedRoundId={selectedRoundId}
                onSelectTask={onSelectTask}
                onSelectRound={onSelectRound}
                onFetchRoundSummary={onFetchRoundSummary}
              />

            </>
          )}

          {activeTab === "advanced" && (
            <>
              <section className="soft-card">
                <h3>显示与诊断</h3>
                <label><input type="checkbox" checked={showTechnicalDetails} onChange={e => onShowTechnicalDetails?.(e.target.checked)} /> 显示消息技术详情</label>
                <label htmlFor="viewer-select">角色视角</label>
                <select className="ctrl" id="viewer-select" aria-label="viewer-nav" value={viewer} onChange={(e) => onViewer(e.target.value)}>
                  <option value="owner">项目拥有者</option>
                  {(state.roles ?? []).map((role) => <option key={role.id} value={role.id}>角色视角：{role.name}</option>)}
                </select>
                <details className="sub-fold"><summary>工作区位置</summary><p className="mono">{state.workspace?.dataPath}</p></details>
              </section>
              <details className="soft-card soft-fold">
                <summary>高级：手动发起 Plan 讨论 / 方案草案</summary>
                <div className="fold-body">
                  <div className="field-grid">
                    <select className="ctrl" aria-label="disc-task" disabled={isRestoredReadOnly || collabBusy} value={discTask} onChange={(e) => setDiscTask(e.target.value)}>
                      <option value="">讨论任务</option>
                      {tasks.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
                    </select>
                    <select className="ctrl" aria-label="disc-round" disabled={isRestoredReadOnly || collabBusy} value={discRound} onChange={(e) => setDiscRound(e.target.value)}>
                      <option value="">讨论轮次</option>
                      {rounds.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                    </select>
                    <select className="ctrl" aria-label="disc-candidate" disabled={isRestoredReadOnly || collabBusy} value={discCandidate} onChange={(e) => setDiscCandidate(e.target.value)}>
                      <option value="">候选工作区</option>
                      {candidates.map((c) => <option key={c.candidateId} value={c.candidateId}>{c.candidateId.slice(0, 8)}</option>)}
                    </select>
                    <select className="ctrl" aria-label="disc-role-1" disabled={isRestoredReadOnly || collabBusy} value={discRole1} onChange={(e) => setDiscRole1(e.target.value)}>
                      <option value="">首发角色</option>
                      {(state.roles ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                    <select className="ctrl" aria-label="disc-role-2" disabled={isRestoredReadOnly || collabBusy} value={discRole2} onChange={(e) => setDiscRole2(e.target.value)}>
                      <option value="">（可选）交替角色 2</option>
                      {(state.roles ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                    <input className="ctrl" aria-label="disc-max-turns" disabled={isRestoredReadOnly || collabBusy} value={discMaxTurns} onChange={(e) => setDiscMaxTurns(e.target.value)} placeholder="轮次上限 1..6" />
                  </div>
                  <input className="ctrl" aria-label="disc-prompt" disabled={isRestoredReadOnly || collabBusy} value={discPrompt} onChange={(e) => setDiscPrompt(e.target.value)} placeholder="讨论触发主题" />
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn btn-soft"
                      disabled={isRestoredReadOnly || collabBusy || !discTask || !discRound || !discCandidate || !discRole1 || !discPrompt.trim()}
                      onClick={() => void onCreateDiscussion({
                        taskId: discTask,
                        roundId: discRound,
                        candidateId: discCandidate,
                        participantRoleIds: [discRole1, ...(discRole2 && discRole2 !== discRole1 ? [discRole2] : [])],
                        maxTurns: Number(discMaxTurns) || 2,
                        body: discPrompt,
                      })}
                    >
                      准备 Plan 模式只读讨论
                    </button>
                  </div>

                  {(state.collaboration?.discussions ?? []).map((d) => (
                    <div key={d.id} className="space-resource-item">
                      <div><strong>讨论 {d.id.slice(0, 8)}</strong> · {d.state} · 已保留 {d.reservedTurns}/{d.maxTurns} · 已完成 {d.completedTurns}</div>
                      <div className="button-row btn-row">
                        {d.state === "prepared" && (
                          <button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || collabBusy} onClick={() => void onStartDiscussion(d)}>开始协作</button>
                        )}
                        {(d.state === "paused" || d.state === "blocked" || d.state === "unknown") && (
                          <button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || collabBusy} onClick={() => void onResumeDiscussion(d, d.state === "unknown")}>继续协作</button>
                        )}
                        {(d.state === "prepared" || d.state === "running" || d.state === "paused" || d.state === "blocked") && (
                          <button type="button" className="btn btn-soft secondary-btn" disabled={isRestoredReadOnly || collabBusy} onClick={() => void onCancelDiscussion(d)}>取消讨论</button>
                        )}
                      </div>
                    </div>
                  ))}

                  <input className="ctrl" aria-label="plan-title-input" disabled={isRestoredReadOnly || collabBusy} value={planTitle} onChange={(e) => setPlanTitle(e.target.value)} placeholder="方案标题" />
                  <textarea className="ctrl" aria-label="plan-body-input" disabled={isRestoredReadOnly || collabBusy} value={planBody} onChange={(e) => setPlanBody(e.target.value)} placeholder="方案说明" />
                  <div className="field-grid">
                    <input className="ctrl" aria-label="plan-paths-input" disabled={isRestoredReadOnly || collabBusy} value={planPaths} onChange={(e) => setPlanPaths(e.target.value)} placeholder="相对路径（逗号分隔）" />
                    <input className="ctrl" aria-label="plan-acceptance-input" disabled={isRestoredReadOnly || collabBusy} value={planAcceptance} onChange={(e) => setPlanAcceptance(e.target.value)} placeholder="验收条款（逗号分隔）" />
                  </div>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn btn-soft"
                      disabled={isRestoredReadOnly || collabBusy || !discTask || !discRound || !discCandidate || !planTitle.trim() || !planBody.trim()}
                      onClick={() => void onCreatePlan({
                        taskId: discTask,
                        roundId: discRound,
                        candidateId: discCandidate,
                        title: planTitle,
                        body: planBody,
                        paths: planPaths.split(",").map((s) => s.trim()).filter(Boolean),
                        acceptance: planAcceptance.split(",").map((s) => s.trim()).filter(Boolean),
                      })}
                    >
                      创建方案草案
                    </button>
                  </div>
                  {(state.collaboration?.plans ?? []).map((p) => (
                    <div key={`${p.planId}:${p.version}`} className="space-resource-item">
                      <div><strong>{p.title}</strong> v{p.version} · {p.state}</div>
                      {p.state === "draft" && (
                        <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || collabBusy || viewer !== "owner"} onClick={() => void onReviewPlan(p)}>提交独立审核</button>
                      )}
                    </div>
                  ))}
                </div>
              </details>
            </>
          )}

          {activeTab === "queue" && (
            <>
              <section className="soft-card">
                <h3>执行队列</h3>
                <p className="meta">Build 模式受控执行：严格按顺序排队，仅在确认后启动下一项，不自动执行。</p>
                <div className="field-grid">
                  <select className="ctrl" aria-label="queue-task" value={queueTask} onChange={(event) => onQueueTask(event.target.value)}>
                    <option value="">选择队列任务</option>
                    {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
                  </select>
                  <select className="ctrl" aria-label="queue-round" value={queueRound} onChange={(event) => onQueueRound(event.target.value)}>
                    <option value="">选择队列轮次</option>
                    {rounds.map((round) => <option key={round.id} value={round.id}>{round.label}</option>)}
                  </select>
                </div>
                <div className="button-row btn-row">
                  <button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || queueBusy || !queueTask || !queueRound} onClick={() => void onEnqueueJob(queueTask, queueRound)}>
                    加入执行队列
                  </button>
                  <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || queueBusy || !hasQueuedJob} onClick={() => void onStartNextQueue()}>
                    执行下一项
                  </button>
                </div>
                {queueStatus && <div className="status-box" role="status">{queueStatus}</div>}
                <ul className="space-resource-list">
                  {[...(state.queue ?? [])]
                    .sort((a, b) => {
                      const rank = (s: string) =>
                        s === "interrupted_unknown" || s === "failed"
                          ? 0
                          : s === "running" || s === "starting" || s === "queued"
                            ? 1
                            : 2;
                      return rank(a.state) - rank(b.state) || a.sequence - b.sequence;
                    })
                    .map((job) => {
                      const acked = Boolean(job.unknownAcknowledged || state.queueAcknowledgedIds?.includes(job.id));
                      const taskTitleText = tasks.find((t) => t.id === job.taskId)?.title ?? `任务#${job.taskId.slice(0, 6)}`;
                      const roundLabelText = rounds.find((r) => r.id === job.roundId)?.label ?? `轮次#${job.roundId.slice(0, 6)}`;
                      const stateTone =
                        job.state === "succeeded"
                          ? "ok"
                          : job.state === "failed" || job.state === "interrupted_unknown"
                            ? "err"
                            : job.state === "running" || job.state === "starting"
                              ? "info"
                              : "muted";
                      return (
                        <li key={job.id} className="space-resource-item" data-testid="queue-job">
                          <div className="row-between">
                            <strong>
                              #{job.sequence} · {taskTitleText} / {roundLabelText}
                            </strong>
                            <span className={`tag ${stateTone}`}>
                              {queueStateLabel(job.state)}
                              {acked ? " · 已确认" : ""}
                            </span>
                          </div>
                          {job.errorMessage && <div className="error" style={{ marginTop: "4px" }}>{job.errorMessage}</div>}
                          <details className="sub-fold">
                            <summary>技术详情</summary>
                            <div className="meta mono" style={{ marginTop: "4px" }}>
                              后端：{job.backend} · taskId：{job.taskId} · roundId：{job.roundId}
                              {job.agentRequestId ? ` · 请求 ID：${job.agentRequestId}` : ""}
                              {job.errorCode ? ` · 错误码：${job.errorCode}` : ""}
                            </div>
                          </details>
                          <div className="btn-row" style={{ marginTop: "6px" }}>
                            {job.runId && (
                              <button type="button" className="btn btn-soft" onClick={() => onSelectRun(job.runId!)}>
                                查看运行日志
                              </button>
                            )}
                            {(job.state === "queued" || job.state === "starting" || job.state === "running") && (
                              <button type="button" className="btn btn-danger-soft" disabled={isRestoredReadOnly || queueBusy} onClick={() => void onCancelQueueJob(job.id)}>
                                取消队列任务
                              </button>
                            )}
                            {(job.state === "starting" || job.state === "running") && (
                              <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || queueBusy} onClick={() => void onRecoverQueueJob(job.id)}>
                                恢复队列任务
                              </button>
                            )}
                            {job.state === "interrupted_unknown" && !acked && (
                              <button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || queueBusy} onClick={() => void onAcknowledgeQueueJob(job.id)}>
                                确认未知结果
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                </ul>
              </section>

              <details className="soft-card soft-fold">
                <summary>开发者诊断与上下文账本</summary>
                <div className="fold-body">
                  <div className="soft-subcard">
                    <h4>本地诊断 Run</h4>
                    <p className="meta">仅运行产品自带只读诊断，不连接 Agent，不执行用户项目脚本。</p>
                    <div className="field-grid">
                      <select className="ctrl" aria-label="run-task" disabled={isRestoredReadOnly} value={runTask} onChange={(event) => { onRunTask(event.target.value); onRunRound(""); }}>
                        <option value="">选择任务</option>
                        {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
                      </select>
                      <select className="ctrl" aria-label="run-round" disabled={isRestoredReadOnly} value={runRound} onChange={(event) => onRunRound(event.target.value)}>
                        <option value="">选择 round</option>
                        {rounds.filter((round) => state.graph?.edges.some((edge) => edge.from === runTask && edge.to === round.id))
                          .map((round) => <option key={round.id} value={round.id}>{round.label}</option>)}
                      </select>
                    </div>
                    {unknown && (
                      <label>
                        <input type="checkbox" disabled={isRestoredReadOnly} aria-label="acknowledge-unknown" checked={Boolean(ack)} onChange={(event) => onAck(event.target.checked ? unknown.id : "")} />
                        保留未知结果并开始新诊断
                      </label>
                    )}
                    <div className="btn-row">
                      <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly} onClick={() => { if (runTask && runRound) void onStartRun(runTask, runRound, ack || undefined); }}>
                        启动本地诊断
                      </button>
                    </div>
                    <ul>
                      {state.runs?.map((run) => (
                        <li key={run.id}>
                          <button type="button" className="btn btn-soft" onClick={() => onSelectRun(run.id)}>{run.id.slice(0, 8)}</button>{" "}
                          {run.state} · exit {run.exitCode ?? "null"} · {run.endReason ?? "pending"}
                          {run.materialsCleaned ? ` · ${run.cleanupNote ?? "原运行材料已清理"}` : ""}
                          {!["succeeded", "failed", "cancelled", "timed_out"].includes(run.state) && (
                            <button type="button" className="btn btn-danger-soft" disabled={isRestoredReadOnly} onClick={() => void onCancelRun(run.id)}>取消</button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="soft-subcard" aria-label="codex-integration">
                    <h4>Codex 集成（app-server）与候选工作区</h4>
                    <div className="status-box" role="status" aria-label="codex-connection-status">
                      <div>
                        状态：{providerStatusLabel(state.codexStatus?.status ?? "unconfigured")}（{state.codexStatus?.status ?? "unconfigured"}）
                        {state.codexStatus?.running ? " · 运行中" : ""}
                      </div>
                      <div>
                        版本：{state.codexStatus?.cliVersion ?? "未检测"} · 适配器：{state.codexStatus?.backendVersion ?? "unconfigured"} · 模型：{state.codexStatus?.model ?? "未设置"}
                      </div>
                      {state.codexStatus?.reason && <div className="meta">说明：{state.codexStatus.reason}</div>}
                    </div>
                    <div className="btn-row">
                      <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || codexBusy} onClick={() => void onCheckCodex()}>
                        检查 Codex 连接
                      </button>
                    </div>
                    <div className="field-grid">
                      <select className="ctrl" aria-label="codex-task" disabled={isRestoredReadOnly} value={codexTask} onChange={(event) => setCodexTask(event.target.value)}>
                        <option value="">选择 Codex 任务</option>
                        {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
                      </select>
                      <select className="ctrl" aria-label="codex-round" disabled={isRestoredReadOnly} value={codexRound} onChange={(event) => setCodexRound(event.target.value)}>
                        <option value="">选择 Codex 轮次</option>
                        {rounds.map((round) => <option key={round.id} value={round.id}>{round.label}</option>)}
                      </select>
                      <select className="ctrl" aria-label="codex-role" disabled={isRestoredReadOnly} value={codexRole} onChange={(event) => { setCodexRole(event.target.value); setCodexSession(""); }}>
                        <option value="">选择 Codex 角色</option>
                        {selectableCodexRoles.map((role) => <option key={role.id} value={role.id}>{role.name} ({role.kind} · {role.agentConfig})</option>)}
                      </select>
                      <select className="ctrl" aria-label="codex-candidate" disabled={isRestoredReadOnly} value={codexCandidate} onChange={(event) => { setCodexCandidate(event.target.value); setCodexSession(""); }}>
                        <option value="">选择候选工作区</option>
                        {candidates.map((candidate) => <option key={candidate.candidateId} value={candidate.candidateId}>{candidate.candidateId.slice(0, 8)} · {candidate.state}</option>)}
                      </select>
                      <select className="ctrl" aria-label="codex-session" disabled={isRestoredReadOnly} value={codexSession} onChange={(event) => setCodexSession(event.target.value)}>
                        <option value="">新建线程（thread/start）</option>
                        {activeAgentSessions.map((session) => <option key={session.id} value={session.id}>继续会话 {session.id.slice(0, 8)} · {session.threadId}</option>)}
                      </select>
                      <input className="ctrl" aria-label="codex-model" disabled={isRestoredReadOnly} value={codexModel} onChange={(event) => setCodexModel(event.target.value)} placeholder={state.codexStatus?.model ? `模型（默认 ${state.codexStatus.model}）` : "模型名称"} />
                    </div>
                    <textarea className="ctrl" aria-label="codex-prompt" disabled={isRestoredReadOnly} value={codexPrompt} onChange={(event) => setCodexPrompt(event.target.value)} placeholder="输入 Codex 任务提示词" rows={2} />
                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn btn-primary"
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
                      <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || codexBusy || !hasQueuedJob} onClick={() => void onStartNextQueue()}>
                        启动 Codex 下一项
                      </button>
                    </div>
                    {codexStatusMessage && <p role="status" className="meta">{codexStatusMessage}</p>}
                  </div>

                  <div className="soft-subcard" aria-label="上下文交付投影" data-testid="context-deliveries-panel">
                    <h4>上下文交付与会话重建</h4>
                    {contextDeliveries && !contextDeliveries.available ? (
                      <p className="meta">当前旧库不含上下文交付账本（unavailable）。</p>
                    ) : (contextDeliveries?.items ?? []).length === 0 ? (
                      <p className="meta">尚无上下文交付记录。</p>
                    ) : (
                      <ul className="space-resource-list">
                        {(contextDeliveries?.items ?? []).map((item) => (
                          <li key={item.id} className="space-resource-item" data-testid={`context-delivery-${item.id}`}>
                            <div className="btn-row">
                              <span className="tag info">{item.mode}</span>
                              <span
                                className={`tag ${
                                  item.state === "acknowledged"
                                    ? "ok"
                                    : item.state === "unknown" || item.state === "rebuild_required"
                                      ? "warn"
                                      : item.state === "failed"
                                        ? "err"
                                        : "muted"
                                }`}
                              >
                                {item.state}
                              </span>
                              <span className="meta">
                                contextBytes: {item.contextBytes} · promptBytes: {item.promptBytes ?? "未发送"}
                              </span>
                            </div>
                            <div className="meta">
                              角色 {item.roleId.slice(0, 8)} · 用途 {item.purpose} · 后端 {item.backend} · 会话 {item.sessionId ? item.sessionId.slice(0, 8) : "待绑定"}
                              {item.rebuildReason ? ` · 重建原因: ${item.rebuildReason}` : ""}
                            </div>
                            {item.sources.length > 0 && (
                              <div className="meta">
                                来源：{item.sources.map((s) => `${s.kind}:${s.id.slice(0, 8)} v${s.version}(${s.effectiveStatus}/${s.changeType} ${s.segmentStart}-${s.segmentEnd}/${s.totalBytes}B${s.complete ? "" : " 未完"})`).join("；")}
                              </div>
                            )}
                            {item.omissions.length > 0 && (
                              <div className="meta">
                                遗漏：{item.omissions.map((o) => `${o.id ? `${o.kind}:${o.id.slice(0, 8)} ` : ""}${o.reason}`).join("；")}
                              </div>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </details>
            </>
          )}

          {activeTab === "storage" && (
            <>
              <details className="soft-card soft-fold"><summary>存储空间与清理</summary><div className="fold-body">
              <section className="soft-card">
                <h3>空间管理</h3>
                {(state.developmentRounds ?? state.collaboration?.developmentRounds ?? []).length > 0 && (
                  <div className="dev-closure-overview" aria-label="轮次收尾与清理状态">
                    <h4>开发轮次收尾</h4>
                    <ul className="space-resource-list">
                      {(state.developmentRounds ?? state.collaboration?.developmentRounds ?? []).map((dr) => {
                        const detail = state.graph?.roundDetails?.[dr.id] ?? state.graph?.roundDetails?.[dr.roundId];
                        const cleanupState = (detail as { cleanupStatus?: string } | undefined)?.cleanupStatus ?? "none";
                        const closure = dr.closure;
                        const canClose =
                          Boolean(onCloseDevelopmentRound) &&
                          ["applied", "failed", "unknown", "verified", "apply_conflict"].includes(dr.state) &&
                          closure?.status !== "complete";
                        const canRecover =
                          Boolean(onRecoverDevelopmentRoundClosure) &&
                          Boolean(closure?.operationId) &&
                          closure?.status !== "complete";
                        return (
                          <li key={dr.id} className="space-resource-item" data-testid={`settings-round-closure-${dr.id}`}>
                            <div className="row-between">
                              <strong>轮次 {dr.id.slice(0, 8)}</strong>
                              <span className="tag muted">{developmentStateLabel(dr.state)}</span>
                            </div>
                            <div className="meta">
                              收尾：{developmentClosureLabel(closure)} · 清理：{cleanupState === "cleaned" ? "已清理" : "未清理"}
                            </div>
                            {closure?.lastError && (
                              <div className="error" role="alert">
                                收尾阻塞错误（{closure.lastError.code}）：{closure.lastError.message}
                              </div>
                            )}
                            {closure && closure.blockedResources.length > 0 && (
                              <div className="meta">
                                阻塞资源：{closure.blockedResources.map((b) => `${b.path} (${b.reason})`).join("；")}
                              </div>
                            )}
                            <div className="button-row btn-row">
                              {canClose && (
                                <button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || collabBusy || viewer !== "owner"} onClick={() => void onCloseDevelopmentRound!(dr)}>
                                  收尾关轮 {dr.id.slice(0, 8)}
                                </button>
                              )}
                              {canRecover && (
                                <button type="button" className="btn btn-soft secondary-btn" disabled={isRestoredReadOnly || collabBusy || viewer !== "owner"} onClick={() => void onRecoverDevelopmentRoundClosure!(dr)}>
                                  恢复收尾 {dr.id.slice(0, 8)}
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                <div className="button-row btn-row">
                  <button type="button" className="btn btn-soft" disabled={spaceBusy} onClick={() => void onRefreshSpace()}>
                    刷新空间统计
                  </button>
                </div>
                {spaceSnapshot && (
                  <div className="space-totals-grid">
                    <div className="trio-cell">
                      <span className="trio-label">已登记逻辑容量</span>
                      <span className="trio-val">{formatReadableBytes(spaceSnapshot.totals.registeredPathBytes)}</span>
                    </div>
                    <div className="trio-cell">
                      <span className="trio-label">引用容量</span>
                      <span className="trio-val">{formatReadableBytes(spaceSnapshot.totals.logicalReferencedBytes)}</span>
                    </div>
                    <div className="trio-cell">
                      <span className="trio-label">实际磁盘占用</span>
                      <span className="trio-val">{formatReadableBytes(spaceSnapshot.totals.allocatedBytes)}</span>
                    </div>
                  </div>
                )}
                {spaceSnapshot && (
                  <details className="sub-fold">
                    <summary>技术详情（精确字节）</summary>
                    <div className="meta mono" style={{ marginTop: "4px" }}>
                      逻辑字节：{spaceSnapshot.totals.registeredPathBytes} B · 引用字节：
                      {spaceSnapshot.totals.logicalReferencedBytes} B · 实际占用：
                      {spaceSnapshot.totals.allocatedBytes !== null ? `${spaceSnapshot.totals.allocatedBytes} B` : "未测量"}
                    </div>
                  </details>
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
                        {resourcePresenceLabel(entry.presence)} · {formatReadableBytes(entry.logicalBytes)}
                      </div>
                      <details className="sub-fold">
                        <summary>技术详情</summary>
                        <div className="meta mono" style={{ marginTop: "4px" }}>
                          ID：{entry.resourceId} · 类型：{entry.kind} · presence：{entry.presence} · 精确大小：
                          {entry.logicalBytes !== null ? `${entry.logicalBytes} bytes` : "未测量"} · 状态原因：
                          {entry.reasons.join(", ") || "ready"}
                        </div>
                      </details>
                      {entry.consumers.filter((c) => c.state === "active").length > 0 && (
                        <div className="button-row btn-row" style={{ marginTop: "6px" }}>
                          {entry.consumers
                            .filter((c) => c.state === "active")
                            .map((consumer) => (
                              <button
                                key={consumer.consumerId}
                                type="button"
                                className="btn btn-soft secondary-btn"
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
                <div className="button-row btn-row">
                  <button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || spaceBusy || spaceSelectedIds.length === 0} onClick={() => void onPlanSpaceCleanup()}>
                    生成清理计划
                  </button>
                  <button type="button" className="btn btn-danger" disabled={isRestoredReadOnly || spaceBusy || !spacePlan || spacePlan.status !== "ready"} onClick={() => void onExecuteSpaceCleanup()}>
                    确认清理
                  </button>
                  <button type="button" className="btn btn-soft secondary-btn" disabled={isRestoredReadOnly || spaceBusy || !spaceRecovery.activeLocator || Boolean(spaceRecovery.malformedError)} onClick={() => void onRecoverSpaceCleanup()}>
                    继续清理
                  </button>
                </div>
                {spaceRecovery.requiresSelection && (
                  <div className="field-row">
                    <label className="field-label">
                      选择待续清理操作
                      <select className="ctrl" aria-label="recovery-operation-select" disabled={isRestoredReadOnly || spaceBusy} value={selectedRecoveryOpId} onChange={(event) => onSelectRecoveryOp(event.target.value)}>
                        <option value="">请选择待续清理操作</option>
                        {spaceRecovery.validOps.map((op) => (
                          <option key={op.operationId} value={op.operationId}>{op.operationId} ({op.status} · {op.planId})</option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
                <div className="status-box space-result-region" role="region" aria-label="空间管理结果">
                  {spaceRecovery.malformedError && <p role="alert" className="error">{spaceRecovery.malformedError}</p>}
                  <div>{spaceStatus || "尚无空间操作记录。"}</div>
                  {spaceRecovery.activeLocator && !spaceResult && (
                    <div>可续清理操作：{spaceRecovery.activeLocator.operationId}（状态 {spaceRecovery.activeLocator.status} · 计划 {spaceRecovery.activeLocator.planId}）</div>
                  )}
                  {spacePlan && (
                    <div>
                      计划 {spacePlan.planId}：{spacePlan.status} · 预计可释放 {formatReadableBytes(spacePlan.cost.logicalReclaimableBytes)}（{spacePlan.cost.logicalReclaimableBytes} bytes）
                      {spacePlan.blocked.length > 0 && (
                        <div>阻塞：{spacePlan.blocked.map((b) => `${b.resourceId}(${b.reasons.join("/")})`).join("；")}</div>
                      )}
                    </div>
                  )}
                  {spaceResult ? (
                    <div>
                      执行结果：{spaceResult.status} · 已清理 {spaceResult.cleanedResourceIds.length} 项 · 已释放 {formatReadableBytes(spaceResult.cost.logicalDeletedBytes)}（{spaceResult.cost.logicalDeletedBytes} bytes）
                      {spaceResult.remaining.length > 0 && (
                        <div>待续清理：{spaceResult.remaining.map((r) => `${r.resourceId}(${r.nextTrigger})`).join("；")}</div>
                      )}
                    </div>
                  ) : (
                    (state.spaceOperations ?? []).map((op) => (
                      <div key={op.operationId}>
                        操作 {op.operationId}：{op.status === "cleaned" ? "已清理" : op.status} · 已清理 {op.cleanedResourceIds.length} 项
                        {op.remaining.length > 0 && (
                          <div>待续清理：{op.remaining.map((r) => `${r.resourceId}(${r.nextTrigger})`).join("；")}</div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </section>

              </div></details>
              <section className="soft-card">
                <h3>备份与恢复</h3>
                <div className="backup-restore-grid">
                  <details className="sub-fold"><summary>备份选项</summary><label className="field-label">
                    附加项目文件（每行一条，可选）
                    <textarea className="ctrl" aria-label="backup-include-paths" rows={2} disabled={isRestoredReadOnly || backupBusy} value={locator.backupIncludePaths} onChange={(event) => onLocatorChange({ backupIncludePaths: event.target.value })} placeholder="例如 docs/guide.md" />
                  </label></details>
                  <label className="field-label">
                    保存到
                    <div className="btn-row">
                      <input className="ctrl" style={{ flex: 1 }} aria-label="backup-destination" disabled={isRestoredReadOnly || backupBusy} value={locator.backupDestination} onChange={(event) => onLocatorChange({ backupDestination: event.target.value })} placeholder="备份输出目录绝对路径" />
                      {desktop && (
                        <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || backupBusy} onClick={() => void handlePickNativePath("backup")}>选择目录</button>
                      )}
                    </div>
                  </label>
                  <div className="button-row btn-row">
                    <button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onCreateBackup()}>创建备份</button>
                    {Boolean(locator.completedBackupOperationId && locator.completedBackupOperationId === locator.backupOperationId) && (
                      <button type="button" className="btn btn-soft secondary-btn" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onCreateNewBackup()}>创建新备份</button>
                    )}

                    {Boolean(locator.backupRecoveryRequired) && (<button type="button" className="btn btn-soft secondary-btn" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onRecoverBackup()}>继续备份</button>)}
                  </div>
                  {backupStatus && <div className="status-box" role="status">{backupStatus}</div>}

                  <label className="field-label">
                    恢复位置（新文件夹）
                    <div className="btn-row">
                      <input className="ctrl" style={{ flex: 1 }} aria-label="restore-target" disabled={isRestoredReadOnly || backupBusy} value={locator.restoreTarget} onChange={(event) => onLocatorChange({ restoreTarget: event.target.value })} placeholder="恢复目标新目录绝对路径" />
                      {desktop && (
                        <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || backupBusy} onClick={() => void handlePickNativePath("restore")}>选择目录</button>
                      )}
                    </div>
                  </label>
                  <div className="button-row btn-row">
                    <button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onCreateRestore()}>恢复到新目录</button>
                    {Boolean(locator.restoreRecoveryRequired) && (<button type="button" className="btn btn-soft secondary-btn" disabled={isRestoredReadOnly || backupBusy} onClick={() => void onRecoverRestore()}>继续恢复</button>)}
                    {Boolean(locator.lastRestoredTarget) && !isRestoredReadOnly && (<button type="button" className="btn btn-primary" disabled={isRestoredReadOnly || backupBusy || !restoredTargetAvailable} onClick={() => void onOpenRestored()}>打开恢复副本</button>)}
                    {isRestoredReadOnly && (<button type="button" className="btn btn-soft secondary-btn" disabled={!isRestoredReadOnly || backupBusy || !originalRootAvailable} onClick={() => void onReturnOriginal()}>返回原工作区</button>)}
                  </div>
                  {restoreStatus && <div className="status-box" role="status">{restoreStatus}</div>}

                  <details
                    className="sub-fold"
                    open={Boolean(
                      backupStatus.includes("失败") ||
                        backupStatus.includes("错误") ||
                        restoreStatus.includes("失败") ||
                        restoreStatus.includes("错误"),
                    )}
                  >
                    <summary>高级恢复选项</summary>
                    <div className="fold-body">
                      <div className="btn-row">
                        {!locator.backupRecoveryRequired && <button type="button" className="btn btn-soft" disabled={backupBusy || isRestoredReadOnly} onClick={() => void onRecoverBackup()}>检查并续传备份</button>}
                        {!locator.restoreRecoveryRequired && <button type="button" className="btn btn-soft" disabled={backupBusy || isRestoredReadOnly} onClick={() => void onRecoverRestore()}>检查并继续恢复</button>}
                      </div>
                      <button type="button" className="btn btn-soft secondary-btn" disabled={backupBusy} onClick={() => void onVerifyBackup()}>校验备份</button>
                      <label className="field-label">
                        已生成备份目录（绝对路径）
                        <input className="ctrl" aria-label="backup-path" disabled={backupBusy} value={locator.backupPath} onChange={(event) => onLocatorChange({ backupPath: event.target.value })} placeholder="backup-... 完整路径" />
                      </label>
                      <label className="field-label">
                        Manifest SHA-256
                        <input className="ctrl" aria-label="backup-manifest-hash" disabled={backupBusy} value={locator.backupManifestHash} onChange={(event) => onLocatorChange({ backupManifestHash: event.target.value })} placeholder="64 位小写 hex" />
                      </label>
                      <label className="field-label">
                        恢复操作 ID
                        <input className="ctrl" aria-label="restore-operation-id" disabled={isRestoredReadOnly || backupBusy} value={locator.restoreOperationId} onChange={(event) => onLocatorChange({ restoreOperationId: event.target.value })} placeholder="restore operation id" />
                      </label>
                    </div>
                  </details>
                </div>
              </section>
            </>
          )}
        </div>
      </aside>
  );

  if (isDockedPanel) {
    return panel;
  }

  return (
    <div className="drawer-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {panel}
    </div>
  );
}
