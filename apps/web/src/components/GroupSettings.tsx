import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ContextDeliveryProjectionItem } from "../App.tsx";
import { setDensity, useAppearanceWarning, useDensity, type ThemePreference } from "../theme.ts";
import type { PlanSummary } from "./PlanCard.tsx";
import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import { BuildIcon, ChevronDownIcon, CloseIcon, FolderIcon, PlusIcon, RadioIcon, SettingsIcon, SunIcon, TasksIcon, UsersIcon } from "./Icons.tsx";
import { avatarInitial, roleToneIndex } from "../role-tone.ts";
import { formatDiscussionError } from "../discussion-status.ts";
import { useFocusTrap } from "../hooks/useFocusTrap.ts";
import { TaskFlow, type LoadedRoundSummary, type TaskFlowGraph } from "./TaskFlow.tsx";
import { MemberForm } from "./settings/MemberForm.tsx";
import { providerName } from "./settings/providerStatus.ts";
import "./settings/MemberSettings.css";
import { CredentialsProbePanel } from "./settings/CredentialsProbePanel.tsx";
import { TaskDraftTools } from "../features/tasks/TaskDraftTools.tsx";
import { ExecutionPanel } from "./settings/ExecutionPanel.tsx";
import { PendingApprovalsCard } from "./settings/PendingApprovalsCard.tsx";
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
  statusKind?: "unchecked" | "ready" | "auth_required" | "not_installed" | "unconfigured" | "error";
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

export interface Role {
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
      return formatDiscussionError(reason);
  }
}

export function providerStatusLabel(status: string): string {
  switch (status) {
    case "configured":
      return "已配置";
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
  conversations?: {id: string; title: string}[];
  activeConversationId?: string | null;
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

export type SettingsTabId = "members" | "tasks" | "queue" | "storage" | "remote" | "appearance" | "advanced";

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
  showAssignments,
  refreshFailed,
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
  currentTaskIds,
  onJumpConversation,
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
  showAssignments?: boolean;
  refreshFailed?: boolean;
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
  currentTaskIds: string[];
  onJumpConversation: (id: string) => void;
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
  const density = useDensity();
  const appearanceWarning = useAppearanceWarning();
  const roles = state.roles ?? [];
  const roleCount = roles.length;
  const [addMemberOpen, setAddMemberOpen] = useState(() => !roleCount);
  const [savedMember, setSavedMember] = useState(false);
  const newMemberRef = useRef<HTMLDivElement | null>(null);
  const connectionRef = useRef<HTMLDetailsElement | null>(null);
  const openConnections = () => {
    if (!connectionRef.current) return;
    connectionRef.current.open = true;
    connectionRef.current.querySelector("summary")?.focus({ preventScroll: true });
    connectionRef.current.scrollIntoView({ block: "start" });
  };
  const [editingRoles, setEditingRoles] = useState<string[]>([]);
  const finishEditing = (id: string) => setEditingRoles(ids => ids.filter(other => other !== id));
  const [confirmDeleteRoleId, setConfirmDeleteRoleId] = useState<string | null>(null);
  const [deletingRoleId, setDeletingRoleId] = useState<string | null>(null);

  const [cfgImplRole, setCfgImplRole] = useState(state.collaboration?.config.implementationRoleId ?? "");
  const [cfgReviewRole, setCfgReviewRole] = useState(state.collaboration?.config.reviewRoleId ?? "");
  const [cfgDiscRole, setCfgDiscRole] = useState(state.collaboration?.config.discussionRoleId ?? "");
  const savedPair = state.collaboration?.config;
  const hasImplementation = roles.some(role => role.kind === "implementation");
  const hasReviewer = roles.some(role => role.kind === "review");
  const canSaveAssignment = roles.some(r => r.kind === "implementation" && r.id === cfgImplRole)
    && roles.some(r => r.kind === "review" && r.id === cfgReviewRole)
    && (!cfgDiscRole || roles.some(r => r.kind === "discussion" && r.id === cfgDiscRole));
  const assignmentSummary = [
    savedPair?.implementationRoleId && "实施 · " + resolveRoleName(roles, savedPair.implementationRoleId),
    savedPair?.reviewRoleId && "审核 · " + resolveRoleName(roles, savedPair.reviewRoleId),
    savedPair?.discussionRoleId && "讨论 · " + resolveRoleName(roles, savedPair.discussionRoleId),
  ].filter(Boolean).join("　");
  useEffect(() => {
    setCfgImplRole(savedPair?.implementationRoleId ?? "");
    setCfgReviewRole(savedPair?.reviewRoleId ?? "");
    setCfgDiscRole(savedPair?.discussionRoleId ?? "");
  }, [savedPair?.implementationRoleId, savedPair?.reviewRoleId, savedPair?.discussionRoleId, state.workspaceBinding?.root]);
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
  const panelRef = useRef<HTMLElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const assignmentRef = useRef<HTMLDetailsElement | null>(null);

  useFocusTrap(panelRef, !hasModalAbove);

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
      if (!next && (activeTab === "advanced" || activeTab === "queue")) {
        setActiveTab("storage");
      }
      return next;
    });
  };

  const effectiveCapabilities = backendCapabilities ?? [];
  const isBound = state.bound !== false;
  const isRestoredReadOnly = isBound && state.workspaceMode === "restored-read-only";
  const tasks = state.tasks ?? [];
  const rounds = state.graph?.nodes.filter((node) => node.kind === "round") ?? [];
  const candidates = (state.candidates ?? []).filter((candidate) => !candidate.materialsCleaned);

  useLayoutEffect(() => {
    if (showAssignments && assignmentRef.current) {
      assignmentRef.current.open = true;
      assignmentRef.current.querySelector("summary")?.focus({ preventScroll: true });
      assignmentRef.current.scrollIntoView({ block: "start" });
      return;
    }
    closeBtnRef.current?.focus();
  }, [showAssignments]);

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

  const isDiagnosticTab = activeTab === "queue" || activeTab === "advanced";
  const settingsHeading = activeTab === "appearance" ? "外观"
    : !isBound ? "设置"
    : activeTab === "members" ? "成员与模型"
    : activeTab === "tasks" ? "任务图"
    : activeTab === "remote" ? "远程与值守"
    : activeTab === "storage" ? "数据与备份"
    : "执行与诊断";

  const renderAppearanceCard = () => (
    <section className="soft-card" aria-label="appearance-settings">
      <div className="row-between">
        <h3>主题模式</h3>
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
      <div className="row-between">
        <h3>界面密度</h3>
        <div className="theme-segment" role="group" aria-label="界面密度">
          {([["compact", "紧凑"], ["comfortable", "舒展"]] as const).map(([value, label]) => (
            <button key={value} type="button"
              className={`theme-segment-btn ${density === value ? "active" : ""}`}
              aria-pressed={density === value} onClick={() => setDensity(value)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {appearanceWarning ? <p role="alert" className="error">{appearanceWarning}</p> :
        <p className="density-sample">预览文字会随字号和行距同步变化。当前偏好保存在这台设备上。</p>}
    </section>
  );

  const panel = (
    <aside
      ref={panelRef}
      className="settings settings-panel"
      role="dialog"
      aria-modal={true}
      aria-label="group-settings"
    >
      <header className="settings-head has-divider">
        <div>
          <h2>{settingsHeading}</h2>
        </div>
        <div className="btn-row">
          {isBound && viewer !== "owner" && <span className="tag info" aria-label="settings-viewer-badge">
            {`角色视角：${resolveRoleName(state.roles, viewer)}`}
          </span>}
          <button
            ref={closeBtnRef}
            type="button"
            className="btn btn-ghost plan-dialog-close"
            onClick={onClose}
            aria-label="关闭 (Esc)"
            title="关闭 (Esc)"
          >
            <CloseIcon size={16} />
          </button>
        </div>
      </header>

      <div className="settings-layout has-rail">
        <nav
          className="settings-rail settings-tabs"
          role="tablist"
          aria-label="应用设置分区"
        >
          {(isBound
            ? ([
                ["members", "成员与模型", UsersIcon],
                ["tasks", "任务图", TasksIcon],
                ["remote", "远程与值守", RadioIcon],
                ["storage", "数据与备份", FolderIcon],
                ["appearance", "外观", SunIcon],
                ...(devMode || isDiagnosticTab ? ([["queue", "执行与诊断", BuildIcon]] as const) : []),
              ] as const)
            : ([
                ["members", "模型与凭证", SettingsIcon],
                ["appearance", "外观", SunIcon],
                ["remote", "远程与值守", RadioIcon],
              ] as const)
          ).map(([id, label, Icon]) => {
            const isSelected = id === "queue" ? isDiagnosticTab
              : !isBound && id === "members" ? activeTab !== "remote" && activeTab !== "appearance"
              : id === activeTab;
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

        <div className="settings-body">
          {activeTab === "appearance" && renderAppearanceCard()}
          {!isBound && (
            <div hidden={activeTab === "remote" || activeTab === "appearance"}>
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
            </div>
          )}

          {activeTab === "remote" && <RemoteSupervisorPanel token={token} />}

          {isBound && isRestoredReadOnly && (
            <div className="status-box" role="status">
              <strong>当前为恢复副本（只读模式）</strong>

              {state.restoreInfo?.sourceRoot && <div>原工作区: {state.restoreInfo.sourceRoot}</div>}
            </div>
          )}

          {isBound && (
            <PendingApprovalsCard
              approvals={state.agentApprovals}
              roles={state.roles}
              isRestoredReadOnly={isRestoredReadOnly}
              busy={codexBusy}
              onDecideApproval={onDecideApproval}
            />
          )}

          {isBound && (
            <div className="member-settings" hidden={activeTab !== "members"}>
              <section className="soft-card member-roster">
                <div className="row-between">
                  <h3>{roleCount ? "项目成员 · " + roleCount : addMemberOpen && !isRestoredReadOnly ? "添加首位成员" : "项目成员"}</h3>
                  {!isRestoredReadOnly && (
                    <div className="btn-row">
                      {roleCount > 0 && onPrepareMembers && (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          aria-label="prepare-project-members"
                          disabled={collabBusy}
                          onClick={() => void onPrepareMembers()}
                        >
                          检查成员
                        </button>
                      )}
                      <button
                        type="button"
                        className={addMemberOpen ? "btn btn-ghost" : "btn btn-soft"}
                        aria-expanded={addMemberOpen}
                        aria-controls="new-project-member"
                        onClick={() => {
                          setAddMemberOpen(!addMemberOpen);
                          if (!addMemberOpen) requestAnimationFrame(() => newMemberRef.current?.querySelector("input")?.focus());
                        }}
                      >
                        {addMemberOpen ? <ChevronDownIcon size={14} className="member-fold-up" /> : <PlusIcon size={14} />}
                        {addMemberOpen ? "收起表单" : "新增成员"}
                      </button>
                    </div>
                  )}
                </div>
                {roleCount === 0 && (
                  <p className="member-note">{isRestoredReadOnly || !addMemberOpen
                    ? "项目中还没有成员。"
                    : "一位实施成员就能开始讨论和修改。需要独立审核时，再添加审核成员。"}</p>
                )}
                {savedMember && refreshFailed && (
                  <p className="member-note" role="status">成员已保存，列表刷新失败。请重新加载项目，无需重复添加。</p>
                )}
                {!isRestoredReadOnly && (
                  <div id="new-project-member" ref={newMemberRef} hidden={!addMemberOpen}>
                    <MemberForm
                      capabilities={effectiveCapabilities}
                      onConnections={openConnections}
                      onSave={({ name, kind, backend, model, effort }) => onAddRole(name, kind, backend, model ?? undefined, effort ?? undefined)}
                      onSaved={() => { setSavedMember(true); setAddMemberOpen(false); }}
                      onFailure={() => setAddMemberOpen(true)}
                    />
                  </div>
                )}
                {(state.roles?.length ?? 0) > 0 && (
                <ul className="member-card-list">
                  {state.roles?.map((role) => {
                    const isEditing = editingRoles.includes(role.id);
                    const toneIndex = roleToneIndex(role.id || role.name);
                    const backendId = role.backend ?? role.agentConfig;
                    const capability = effectiveCapabilities.find(cap => cap.id === backendId);
                    const backendLabel = backendId === "none" ? "未连接模型" : capability ? providerName(capability) : backendId;
                    const rt = memberRuntime?.members.find((m) => m.roleId === role.id) ?? null;
                    const hasConfigError = role.configValid === false;
                    const rtLabel = hasConfigError ? "配置失效" : backendId === "none" ? "未连接模型" : memberRuntimeStatusLabel(rt);
                    const statusTone = hasConfigError
                      ? "warn"
                      : rt?.status === "connected" || rt?.status === "ready_without_session"
                        ? "ok"
                        : rt?.status === "blocked"
                          ? "err"
                          : rt?.status === "rebuild_required" || rt?.status === "unknown"
                            ? "warn"
                            : "muted";
                    return (
                      <li
                        key={role.id}
                        className={`member-card role-tone-${toneIndex}${isEditing ? " is-editing" : ""}`}
                        data-testid={`member-row-${role.id}`}
                      >
                        <div className="member-card-top">
                          <div className="member-card-title">
                            <span className="member-card-avatar" aria-hidden="true">
                              {avatarInitial(role.name)}
                            </span>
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
                                className="btn btn-soft btn-xs"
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
                            {onUpdateRoleConfig && !isRestoredReadOnly && !isEditing && (
                              <button
                                type="button"
                                className="btn btn-soft btn-xs"
                                aria-label={`edit-role-${role.id}`}
                                onClick={() => {
                                  setConfirmDeleteRoleId(null);
                                  setEditingRoles(ids => [...ids, role.id]);
                                }}
                              >
                                编辑配置
                              </button>
                            )}
                            {onDeleteRole && !isRestoredReadOnly && !isEditing && (
                              confirmDeleteRoleId === role.id ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-danger-soft btn-xs"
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
                                    className="btn btn-soft btn-xs"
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
                                  className="btn btn-ghost btn-xs btn-ghost-danger"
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

                        {(backendId !== "none" || hasConfigError) && <div className="member-card-sub">
                          <span>
                            {backendLabel}
                            {role.model ? ` · ${role.model}${role.effort ? ` / ${role.effort}` : ""}` : ""}
                          </span>
                          {hasConfigError && (
                            <span className="status-warn">{role.configReason ? formatDiscussionError(role.configReason) : "请重新选择模型服务。"}</span>
                          )}
                          {!hasConfigError && backendId !== "none" && rt?.reason && rt.status !== "connected" && rt.status !== "ready_without_session" && (
                            <span className="status-warn">{memberRuntimeReasonLabel(rt.reason)}</span>
                          )}
                        </div>}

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
                        {isEditing && onUpdateRoleConfig && !isRestoredReadOnly && (
                          <MemberForm
                            role={role}
                            capabilities={effectiveCapabilities}
                            onConnections={openConnections}
                            onSave={({ backend, provider, model, effort }) => onUpdateRoleConfig(role.id, { backend, provider, model, effort })}
                            onCancel={() => finishEditing(role.id)}
                            onSaved={() => { setSavedMember(true); finishEditing(role.id); }}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
                )}
              </section>

              {viewer === "owner" && (
                <section aria-label="collaboration-settings" className="member-assignments">
                  <details className="member-disclosure" ref={assignmentRef}>
                    <summary>
                      <strong>任务分工</strong>
                      <span>{assignmentSummary || "独立审核与讨论"}</span>
                      <ChevronDownIcon />
                    </summary>
                    <div className="member-disclosure-body">
                      <p className="member-note">{!hasImplementation || !hasReviewer
                        ? "需要独立审核时，先分别添加实施和审核成员。"
                        : "由实施人修改副本，审核人独立验收。最后由你决定是否采纳。"}</p>
                      <div className="member-fields">
                        <label className="field-label">
                          <span>实施</span>
                          <select className="ctrl" aria-label="collab-impl-role" disabled={isRestoredReadOnly || collabBusy || !hasImplementation} value={cfgImplRole} onChange={(e) => setCfgImplRole(e.target.value)}>
                            <option value="">选择实施人</option>
                            {roles.filter(r => r.kind === "implementation").map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                          </select>
                        </label>
                        <label className="field-label">
                          <span>独立审核</span>
                          <select className="ctrl" aria-label="collab-review-role" disabled={isRestoredReadOnly || collabBusy || !hasReviewer} value={cfgReviewRole} onChange={(e) => setCfgReviewRole(e.target.value)}>
                            <option value="">选择审核人</option>
                            {roles.filter(r => r.kind === "review").map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                          </select>
                        </label>
                        <label className="field-label">
                          <span>讨论（可选）</span>
                          <select className="ctrl" aria-label="collab-discussion-role" disabled={isRestoredReadOnly || collabBusy} value={cfgDiscRole} onChange={(e) => setCfgDiscRole(e.target.value)}>
                            <option value="">不指定</option>
                            {roles.filter(r => r.kind === "discussion").map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                          </select>
                        </label>
                      </div>
                      <div className="btn-row">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={isRestoredReadOnly || collabBusy || !canSaveAssignment}
                          onClick={() => void onSaveCollabConfig({
                            implementationRoleId: cfgImplRole,
                            reviewRoleId: cfgReviewRole,
                            discussionRoleId: cfgDiscRole || null,
                          })}
                        >
                          保存并准备成员
                        </button>
                        {devMode && <button type="button" className="btn btn-soft" disabled={isRestoredReadOnly || codexBusy} onClick={() => void onCheckCodex()}>
                          检查 Codex 连接
                        </button>}
                      </div>
                      {devMode && (
                        <details className="sub-fold">
                          <summary>技术详情</summary>
                          <div className="meta mono">
                            配置版本 rev {savedPair?.revision ?? 0} · 实施 ID：{savedPair?.implementationRoleId ?? "无"} · 审核 ID：{savedPair?.reviewRoleId ?? "无"} · 讨论 ID：{savedPair?.discussionRoleId ?? "无"}
                          </div>
                        </details>
                      )}
                    </div>
                  </details>
                  {collabStatusMessage && <div className="status-box" role="status">{collabStatusMessage}</div>}
                </section>
              )}

              <CredentialsProbePanel
                disclosureRef={connectionRef}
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
            </div>
          )}

          {isBound && activeTab === "tasks" && (
            <>
              <TaskFlow
                key={state.activeConversationId}
                conversations={state.conversations}
                conversationId={state.activeConversationId}
                currentTaskIds={currentTaskIds}
                onJumpConversation={onJumpConversation}
                projectId={state.workspace?.projectId ?? ""}
                viewer={viewer}
                graph={state.graph}
                selectedTaskId={selectedTaskId}
                selectedRoundId={selectedRoundId}
                onSelectTask={onSelectTask}
                onSelectRound={onSelectRound}
                onFetchRoundSummary={onFetchRoundSummary}
              />
              {viewer === "owner" && !isRestoredReadOnly && <TaskDraftTools tasks={tasks}
                createTask={onCreateTask} createRound={onCreateRound} taskId={roundTask} onTask={onRoundTask} />}

            </>
          )}

          {isBound && isDiagnosticTab && (
            <>
              <ExecutionPanel
                isRestoredReadOnly={isRestoredReadOnly}
                devMode={devMode}
                tasks={tasks}
                rounds={rounds}
                runs={state.runs}
                roles={state.roles}
                candidates={candidates}
                agentSessions={state.agentSessions}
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

              <section className="soft-card">
                <h3>显示与诊断</h3>
                <label className="dev-check-row">
                  <input type="checkbox" checked={showTechnicalDetails} onChange={e => onShowTechnicalDetails?.(e.target.checked)} />
                  <span>显示消息技术详情</span>
                </label>
                <label htmlFor="viewer-select">角色视角</label>
                <select className="ctrl" id="viewer-select" aria-label="viewer-nav" value={viewer} onChange={(e) => onViewer(e.target.value)}>
                  <option value="owner">项目拥有者</option>
                  {(state.roles ?? []).map((role) => <option key={role.id} value={role.id}>角色视角：{role.name}</option>)}
                </select>
                <details className="sub-fold"><summary>工作区位置</summary><p className="mono">{state.workspace?.dataPath}</p></details>
              </section>
              <details className="soft-card soft-fold">
                <summary>高级选项 · 手动发起只读讨论或起草方案</summary>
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
                      准备只读讨论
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
