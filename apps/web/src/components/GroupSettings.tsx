import { useEffect, useRef, useState } from "react";
import type { ContextDeliveryProjectionItem } from "../App.tsx";
import type { ThemePreference } from "../theme.ts";
import type { PlanSummary } from "./PlanCard.tsx";
import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import { BuildIcon, FolderIcon, RadioIcon, RefreshIcon, SettingsIcon } from "./Icons.tsx";
import { TaskFlow, type LoadedRoundSummary, type TaskFlowGraph } from "./TaskFlow.tsx";
import { CredentialsProbePanel } from "./settings/CredentialsProbePanel.tsx";
import { ExecutionPanel } from "./settings/ExecutionPanel.tsx";
import { RemoteSupervisorPanel } from "./settings/RemoteSupervisorPanel.tsx";
import { StorageBackupPanel } from "./settings/StorageBackupPanel.tsx";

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
  statusKind?: "ready" | "auth_required" | "not_installed" | "unconfigured" | "error";
  detectedPath?: string | null;
  actionHint?: string | null;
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
  switch (entry.status as string) {
    case "unprepared":
      return "待准备";
    case "not_prepared":
      return "待初始化";
    case "preparing":
      return "准备中";
    case "ready":
      return "已就绪";
    case "ready_without_session":
      return "可对话·首次消息建会话";
    case "connected":
      return entry.nativeSessionId && entry.nativeThreadId ? "已连接" : "需要重建";
    case "unconfigured":
      return "未配置";
    case "stale":
      return "配置已变更";
    case "failed":
      return "异常";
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

export function memberRuntimeReasonLabel(reason?: string | null): string {
  if (!reason) return "";
  switch (reason) {
    case "not_prepared":
      return "待初始化";
    case "ready":
      return "已就绪";
    case "unconfigured":
      return "未配置";
    case "stale":
    case "member_config_changed":
      return "配置已变更";
    case "failed":
      return "异常";
    case "unacknowledged_unknown_turn":
      return "存在未确认的异常轮次";
    case "context_delivery_rebuild_required":
      return "上下文投递需要重建会话";
    case "backend_unavailable":
      return "后端不可用";
    case "session_closed":
      return "会话已关闭";
    default:
      return reason;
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
  bound?: boolean;
  workspace?: { projectId: string; name?: string; dataPath?: string };
  workspaceBinding?: { root?: string } | null;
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

export type SettingsTabId = "members" | "tasks" | "queue" | "storage" | "remote" | "advanced";

const DEV_MODE_STORAGE_KEY = "pa_dev_mode";

function loadDevMode(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(DEV_MODE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function GroupSettings({
  state,
  token = "",
  initialTab = "members",
  hasModalAbove = false,
  showTechnicalDetails = false,
  onShowTechnicalDetails,
  themePreference = "light",
  onThemeChange,
  viewer,
  onViewer,
  onAddRole,
  onUpdateRoleConfig,
  onDeleteRole,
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
  onOneClickSpaceCleanup,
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
  token?: string;
  initialTab?: SettingsTabId;
  hasModalAbove?: boolean;
  showTechnicalDetails?: boolean;
  onShowTechnicalDetails?: (value: boolean) => void;
  themePreference?: ThemePreference;
  onThemeChange?: (next: ThemePreference) => void;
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
  onDeleteRole?: (roleId: string) => Promise<void>;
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
  onCreateBackup: (destinationOverride?: string) => Promise<void>;
  onCreateNewBackup: (destinationOverride?: string) => Promise<void>;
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
  onOneClickSpaceCleanup?: () => Promise<void>;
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
  const [devMode, setDevMode] = useState<boolean>(loadDevMode);
  const [roleName, setRoleName] = useState("");
  const [roleKind, setRoleKind] = useState("implementation");
  const [roleAgent, setRoleAgent] = useState("none");
  const [roleModel, setRoleModel] = useState("");
  const [roleEffort, setRoleEffort] = useState("medium");
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [confirmDeleteRoleId, setConfirmDeleteRoleId] = useState<string | null>(null);
  const [deletingRoleId, setDeletingRoleId] = useState<string | null>(null);
  const [editAgent, setEditAgent] = useState("none");
  const [editModel, setEditModel] = useState("");
  const [editEffort, setEditEffort] = useState("low");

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
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const toggleDevMode = () => {
    setDevMode((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(DEV_MODE_STORAGE_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      if (!next && activeTab === "advanced") {
        setActiveTab("storage");
      }
      return next;
    });
  };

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

  const isBound = state.bound !== false;
  const isRestoredReadOnly = isBound && state.workspaceMode === "restored-read-only";
  const tasks = state.tasks ?? [];
  const rounds = state.graph?.nodes.filter((node) => node.kind === "round") ?? [];
  const candidates = (state.candidates ?? []).filter((candidate) => !candidate.materialsCleaned);
  const totalRuns = state.runs?.length ?? 0;
  const succeeded = state.runs?.filter((run) => run.state === "succeeded").length ?? 0;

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

  const showSettingsTabs = !isBound || (activeTab !== "members" && activeTab !== "tasks");

  const renderAppearanceAndDevCard = () => (
    <section className="soft-card" aria-label="appearance-settings">
      <div className="row-between">
        <h3>外观</h3>
        <div className="theme-segment" role="group" aria-label="主题模式">
          {(
            [
              ["light", "浅色"],
              ["dark", "深色"],
              ["system", "跟随系统"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`theme-segment-btn ${themePreference === value ? "active" : ""}`}
              aria-pressed={themePreference === value}
              onClick={() => onThemeChange?.(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <label className="dev-mode-row" style={{ cursor: "pointer" }}>
        <span>开发者模式</span>
        <button
          type="button"
          role="switch"
          aria-checked={devMode}
          aria-label="开发者模式"
          className={`dev-switch ${devMode ? "on" : ""}`}
          onClick={toggleDevMode}
        >
          <span className="dev-switch-thumb" />
        </button>
      </label>
    </section>
  );

  const panel = (
    <aside
      className="settings settings-panel"
      role="dialog"
      aria-modal={true}
      aria-label="group-settings"
    >
      <header className={`settings-head ${showSettingsTabs ? "has-divider" : ""}`}>
        <div>
          <h2>{!isBound ? "设置" : activeTab === "members" ? "成员" : activeTab === "tasks" ? "任务" : "设置"}</h2>

        </div>
        <div className="btn-row">
          {isBound && viewer !== "owner" && <span className="tag info" aria-label="settings-viewer-badge">
            {`角色视角：${resolveRoleName(state.roles, viewer)}`}
          </span>}
          <button ref={closeBtnRef} type="button" className="btn btn-soft" onClick={onClose}>
            关闭 (Esc)
          </button>
        </div>
      </header>

      <div className={`settings-layout ${showSettingsTabs ? "has-rail" : ""}`}>
        {showSettingsTabs && (
          <nav
            className="settings-rail settings-tabs"
            role="tablist"
            aria-label="应用设置分区"
          >
            {(isBound
              ? ([
                  ["storage", "数据管理", FolderIcon],
                  ["queue", "执行与恢复", RefreshIcon],
                  ["remote", "远程与值守", RadioIcon],
                  ...(devMode ? ([["advanced", "开发者工具", BuildIcon]] as const) : []),
                ] as const)
              : ([
                  ["members", "模型与凭证", SettingsIcon],
                  ["remote", "远程与值守", RadioIcon],
                ] as const)
            ).map(([id, label, Icon]) => {
              const isSelected = !isBound
                ? id === "remote"
                  ? activeTab === "remote"
                  : activeTab !== "remote"
                : activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`stab ${isSelected ? "active" : ""}`}
                  onClick={() => setActiveTab(id)}
                >
                  <Icon size={15} />
                  <span>{label}</span>
                </button>
              );
            })}
            <div className="settings-rail-footer">
              <label className="dev-mode-row compact" style={{ cursor: "pointer" }}>
                <span>开发者模式</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={devMode}
                  aria-label="开发者模式"
                  className={`dev-switch ${devMode ? "on" : ""}`}
                  onClick={toggleDevMode}
                >
                  <span className="dev-switch-thumb" />
                </button>
              </label>
            </div>
          </nav>
        )}

        <div className="settings-body">
          {!isBound && activeTab !== "remote" && (
            <>
              <CredentialsProbePanel
                devMode={devMode}
                effectiveCapabilities={effectiveCapabilities}
                modelCredentials={modelCredentials}
                credentialsBusy={credentialsBusy}
                credentialsMessage={credentialsMessage}
                probeResults={probeResults}
                probeBusy={probeBusy}
                onSaveCredential={onSaveCredential}
                onClearCredential={onClearCredential}
                onProbeBackends={onProbeBackends}
              />
              {renderAppearanceAndDevCard()}
            </>
          )}

          {activeTab === "remote" && <RemoteSupervisorPanel token={token} />}

          {isBound && isRestoredReadOnly && (
            <div className="status-box" role="status">
              <strong>当前为恢复副本（只读模式）</strong>

              {state.restoreInfo?.sourceRoot && <div>原工作区: {state.restoreInfo.sourceRoot}</div>}
            </div>
          )}

          {isBound && activeTab === "members" && (
            <>
              <CredentialsProbePanel
                devMode={devMode}
                effectiveCapabilities={effectiveCapabilities}
                modelCredentials={modelCredentials}
                credentialsBusy={credentialsBusy}
                credentialsMessage={credentialsMessage}
                probeResults={probeResults}
                probeBusy={probeBusy}
                onSaveCredential={onSaveCredential}
                onClearCredential={onClearCredential}
                onProbeBackends={onProbeBackends}
              />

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
                                  setConfirmDeleteRoleId(null);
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
                            {onDeleteRole && !isEditing && (
                              confirmDeleteRoleId === role.id ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-danger-soft"
                                    aria-label={`confirm-delete-role-${role.id}`}
                                    disabled={isRestoredReadOnly || deletingRoleId === role.id}
                                    onClick={() => {
                                      setDeletingRoleId(role.id);
                                      void onDeleteRole(role.id).finally(() => {
                                        setDeletingRoleId(null);
                                        setConfirmDeleteRoleId((prev) => (prev === role.id ? null : prev));
                                      });
                                    }}
                                  >
                                    {deletingRoleId === role.id ? "删除中..." : "确认删除"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-soft"
                                    aria-label={`cancel-delete-role-${role.id}`}
                                    disabled={deletingRoleId === role.id}
                                    onClick={() => setConfirmDeleteRoleId(null)}
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-ghost"
                                  aria-label={`delete-role-${role.id}`}
                                  disabled={isRestoredReadOnly || Boolean(deletingRoleId)}
                                  onClick={() => setConfirmDeleteRoleId(role.id)}
                                >
                                  删除
                                </button>
                              )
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
                            <span className="status-warn"> · 原因：{memberRuntimeReasonLabel(rt.reason)}</span>
                          )}
                        </div>

                        {devMode && (
                          <details className="sub-fold">
                            <summary>技术详情</summary>
                            <div className="meta mono" style={{ marginTop: "4px" }}>
                              角色 ID：{role.id} · 配置版本 v{role.configVersion ?? 1}
                              {rt?.nativeSessionId && rt.nativeThreadId
                                ? ` · 原生会话 ${rt.nativeSessionId} · 线程 ${rt.nativeThreadId}`
                                : ""}
                            </div>
                          </details>
                        )}
                        {isEditing && onUpdateRoleConfig && (
                          <div className="role-edit-row">
                            <select
                              className="ctrl"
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
                                  className="ctrl"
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
                                  className="ctrl"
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

              {devMode && (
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
              )}

              {renderAppearanceAndDevCard()}

              {devMode && (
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
              )}
            </>
          )}

          {isBound && activeTab === "tasks" && (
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

          {isBound && activeTab === "advanced" && (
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

          {isBound && activeTab === "queue" && (
            <ExecutionPanel
              isRestoredReadOnly={isRestoredReadOnly}
              devMode={devMode}
              tasks={tasks}
              rounds={rounds}
              runs={state.runs}
              roles={state.roles}
              candidates={candidates}
              agentSessions={state.agentSessions}
              agentApprovals={state.agentApprovals}
              onDecideApproval={onDecideApproval}
              codexStatus={state.codexStatus}
              queue={state.queue}
              queueAcknowledgedIds={state.queueAcknowledgedIds}
              graph={state.graph}
              runTask={runTask}
              onRunTask={onRunTask}
              runRound={runRound}
              onRunRound={onRunRound}
              ack={ack}
              onAck={onAck}
              onStartRun={onStartRun}
              onCancelRun={onCancelRun}
              onSelectRun={onSelectRun}
              queueTask={queueTask}
              onQueueTask={onQueueTask}
              queueRound={queueRound}
              onQueueRound={onQueueRound}
              queueBusy={queueBusy}
              queueStatus={queueStatus}
              onEnqueueJob={onEnqueueJob}
              onStartNextQueue={onStartNextQueue}
              onCancelQueueJob={onCancelQueueJob}
              onRecoverQueueJob={onRecoverQueueJob}
              onAcknowledgeQueueJob={onAcknowledgeQueueJob}
              codexBusy={codexBusy}
              codexStatusMessage={codexStatusMessage}
              onCheckCodex={onCheckCodex}
              onSubmitCodexTask={onSubmitCodexTask}
              contextDeliveries={contextDeliveries}
            />
          )}

          {isBound && activeTab === "storage" && (
            <StorageBackupPanel
              isRestoredReadOnly={isRestoredReadOnly}
              devMode={devMode}
              workspaceRoot={state.workspaceBinding?.root ?? locator.originalRoot ?? ""}
              viewer={viewer}
              collabBusy={collabBusy}
              developmentRounds={state.developmentRounds ?? state.collaboration?.developmentRounds ?? []}
              graph={state.graph}
              spaceOperations={state.spaceOperations}
              restoreSourceRoot={state.restoreInfo?.sourceRoot}
              locator={locator}
              onLocatorChange={onLocatorChange}
              backupBusy={backupBusy}
              backupStatus={backupStatus}
              restoreStatus={restoreStatus}
              onCreateBackup={onCreateBackup}
              onCreateNewBackup={onCreateNewBackup}
              onVerifyBackup={onVerifyBackup}
              onRecoverBackup={onRecoverBackup}
              onCreateRestore={onCreateRestore}
              onRecoverRestore={onRecoverRestore}
              onOpenRestored={onOpenRestored}
              onReturnOriginal={onReturnOriginal}
              spaceSnapshot={spaceSnapshot}
              spaceSelectedIds={spaceSelectedIds}
              onToggleSpaceResource={onToggleSpaceResource}
              spacePlan={spacePlan}
              spaceResult={spaceResult}
              spaceStatus={spaceStatus}
              spaceBusy={spaceBusy}
              spaceRecovery={spaceRecovery}
              selectedRecoveryOpId={selectedRecoveryOpId}
              onSelectRecoveryOp={onSelectRecoveryOp}
              onRefreshSpace={onRefreshSpace}
              onReleaseConsumer={onReleaseConsumer}
              onPlanSpaceCleanup={onPlanSpaceCleanup}
              onExecuteSpaceCleanup={onExecuteSpaceCleanup}
              onRecoverSpaceCleanup={onRecoverSpaceCleanup}
              onOneClickSpaceCleanup={onOneClickSpaceCleanup}
              onCloseDevelopmentRound={onCloseDevelopmentRound}
              onRecoverDevelopmentRoundClosure={onRecoverDevelopmentRoundClosure}
            />
          )}
        </div>
      </div>
    </aside>
  );

  return (
    <div className="drawer-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {panel}
    </div>
  );
}
