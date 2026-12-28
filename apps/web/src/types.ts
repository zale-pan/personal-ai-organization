import type { PlanSummary } from "./components/PlanCard.tsx";
import type { DirectBuildItem } from "./components/DirectBuildCard.tsx";
import type { DevelopmentRoundSummary } from "./components/DevelopmentRound.tsx";
import type { TaskFlowGraph } from "./components/TaskFlow.tsx";
import type {
  AgentApprovalSummary,
  AgentRequestSummary,
  AgentSessionSummary,
  CodexStatusSummary,
  CollaborationConfigSummary,
  CandidateSummary,
  DiscussionSummary,
  KnowledgeSummary,
  PersistedSpaceOperation,
  QueueJob,
} from "./components/GroupSettings.tsx";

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

export interface Attachment {
  name: string;
  mime: string;
  sha256: string;
}

export interface MessageSourceRef {
  sessionId?: string;
  turnId?: string;
  itemId?: string;
  attempt?: number;
}

export interface Message {
  progress?: boolean;
  conversationId?: string;
  audience?: string[];
  id: string;
  author: string;
  body: string;
  roleId: string | null;
  createdAt?: string;
  attachments: Attachment[];
  source?: MessageSourceRef | null;
}

export interface Task {
  id: string;
  title: string;
  state: string;
  synthetic: boolean;
}

export type Graph = TaskFlowGraph;

export interface Run {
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

export interface WorkspaceBinding {
  epoch: number;
  instanceId: string;
  projectId: string;
  root: string;
  workspaceMode: "read-write" | "restored-read-only";
}

export interface ContextDeliveryProjectionItem {
  id: string;
  roleId: string;
  taskId: string;
  roundId: string;
  purpose: string;
  sessionId: string | null;
  threadId: string | null;
  generationId: string;
  backend: string;
  mode: "initial" | "delta" | "rebuild";
  state: "planned" | "in_flight" | "acknowledged" | "failed" | "unknown" | "rebuild_required";
  rebuildReason: string | null;
  contextBytes: number;
  promptBytes: number | null;
  payloadHash: string | null;
  sources: Array<{
    kind: string;
    id: string;
    version: number;
    effectiveStatus: string;
    changeType: string;
    segmentStart: number;
    segmentEnd: number;
    totalBytes: number;
    complete: boolean;
  }>;
  omissions: Array<{ kind?: string; id?: string; version?: number; reason: string }>;
  createdAt: string;
  acknowledgedAt: string | null;
}

export interface RestoreInfoSummary {
  restoreId: string;
  backupId: string;
  backupManifestHash: string;
  operationId: string;
  sourceRoot: string;
  targetRoot: string;
  completedAt: string;
}

export interface ConversationItem {
  id: string;
  projectId: string;
  title: string;
  mode: "plan" | "build";
  sourceConversationId: string | null;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
}

export interface ConversationHandoffItem {
  id: string;
  projectId: string;
  fromConversationId: string;
  toConversationId: string;
  title: string;
  content: string;
  mode: "plan" | "build";
  sourceMessageIds: string[];
  taskId?: string;
  targetMessageId?: string;
  createdAt: string;
}

export interface MessagePage {
  hasMore: boolean;
  hasNewer: boolean;
  before?: string;
  after?: string;
}

export interface State {
  sendReceipts?: Record<string, string>;
  messagePage?: MessagePage;
  changeSeq?: number;
  workSummary?: import("../../../packages/graph/work-summary.ts").WorkSummary[];
  bound: boolean;
  workspace?: { projectId: string; name: string; dataPath: string };
  workspaceMode?: "read-write" | "restored-read-only" | null;
  restoreId?: string | null;
  restoreInfo?: RestoreInfoSummary | null;
  workspaceBinding?: WorkspaceBinding | null;
  roles?: Role[];
  messages?: Message[];
  conversations?: ConversationItem[];
  activeConversationId?: string | null;
  handoffs?: ConversationHandoffItem[];
  directBuilds?: DirectBuildItem[];
  taskFilePaths?: Record<string, { taskId?: string; updatedAt: string; paths: string[]; incomplete?: boolean; headline?: string }>;
  tasks?: Task[];
  graph?: Graph;
  runs?: Run[];
  candidates?: CandidateSummary[];
  codexStatus?: CodexStatusSummary | null;
  agentRequests?: AgentRequestSummary[];
  agentSessions?: AgentSessionSummary[];
  agentApprovals?: AgentApprovalSummary[];
  queue?: QueueJob[];
  queueAcknowledgedIds?: string[];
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

export type ModelApiBackendId = "openai-api" | "deepseek-api";

export type BackendProbeTarget =
  | "all"
  | "codex-app-server"
  | "deepseek-harness"
  | "agy"
  | "openai-api"
  | "deepseek-api";

export interface ServerCredentialStatus {
  configured: boolean;
  source: "runtime" | "env" | "none";
  maskedKey: string | null;
  baseUrl: string | null;
}

export interface RunLogChunk {
  bytes_base64: string;
  next_offset?: number;
  materialsCleaned?: boolean;
  cleanupNote?: string;
}
