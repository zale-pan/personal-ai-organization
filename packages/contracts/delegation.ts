export type DelegationBackend = "openai-api" | "deepseek-api";
export type AssistantBackend = DelegationBackend | "codex-cli";
export type DelegationStatus = "planning" | "implementing" | "reviewing" | "paused" | "blocked" |
  "cancelled" | "ready" | "applied" | "failed" | "discarded" | "reverted";

export interface DelegationStep {
  title: string;
  role: string;
  paths: string[];
  acceptance: string;
  summary?: string;
}

export interface DelegationRequest {
  requestId: string;
  conversationId: string;
  goal: string;
  paths: string[];
  backendId: DelegationBackend;
  maxSteps: number;
  maxMinutes: number;
  autoApply?: boolean;
  sourceMessageId?: string;
}

export interface Delegation extends DelegationRequest {
  id: string;
  revision: number;
  status: DelegationStatus;
  model: string;
  steps: DelegationStep[];
  completedSteps: number;
  summary: string;
  candidateId: string;
  directBuildId?: string;
  createdAt: string;
  updatedAt: string;
  usage: DelegationUsage;
  audit: { at: string; actor: "owner" | "delegate" | "system"; text: string }[];
}

export interface DelegationProvider {
  backendId: AssistantBackend;
  model: string;
  available: boolean;
}

export interface DelegationList {
  items: Delegation[];
  watch?: import("./watch.ts").WatchState;
  providers: DelegationProvider[];
  workspaceBinding: { epoch: number; instanceId: string; projectId: string; root: string; workspaceMode: string } | null;
}

export interface DelegationUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface DelegationModelContext {
  goal: string;
  paths: string[];
  backendId: DelegationBackend;
  model: string;
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  maxSteps: number;
  sourcePath: string;
  candidateId: string;
  projectId: string;
  roundId: string;
  originals: Record<string, string | null>;
  usage: DelegationUsage;
  saveUsage: (usage: DelegationUsage) => void;
  maxRequests?: number;
  maxCostUsd?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  signal: AbortSignal;
  steps: DelegationStep[];
  requestId: string;
}
