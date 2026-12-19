import type { DelegationBackend, DelegationUsage } from "./delegation.ts";

export const WATCH_MAX_REQUESTS = 24;
export const WATCH_MAX_COST_USD = 0.10;
export type WatchMode = "observe" | "advance";
export type WatchPlanRef = { planId: string; version: number; fingerprint: string };
export type WatchScope = { taskId?: string; taskTitle?: string; plan?: WatchPlanRef };

// Owner-only links into the current project's work summary, never model input.
export type WatchPendingItem = {
  kind: "plan" | "round" | "direct" | "discussion" | "job" | "task";
  id: string;
  taskId: string;
  reason: string;
  at: string;
  updatedAt?: string;
};

export type WatchTarget = {
  id: string;
  title: string;
  state: string;
  detail: string;
  actions: string[];
};

export type WatchDecision = {
  action: "wait" | "ask" | "finish" | "act";
  reason: string;
  targetId?: string;
  operation?: string;
};

export type WatchState = WatchScope & {
  mode: WatchMode;
  id: string;
  goal: string;
  status: "watching" | "paused" | "stopped" | "attention" | "done";
  backendId: DelegationBackend;
  createdAt: string;
  expiresAt: string;
  lastCheckedAt?: string;
  summary: string;
  usage: DelegationUsage;
  events: { at: string; text: string }[];
  pendingItems?: WatchPendingItem[];
  revision: number;
};
