import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import type { DirectBuildItem } from "./DirectBuildCard.tsx";
import type { AgentApprovalSummary, DiscussionSummary, DiscussionStepSummary, QueueJob } from "./GroupSettings.tsx";
import type { PlanSummary } from "./PlanCard.tsx";
import type { State } from "../types.ts";

// The state endpoint includes these identifiers. Older snapshots can lack
// them, so never choose a speaker by turn count or the project's current pair.
type Discussion = Omit<DiscussionSummary, "steps"> & {
  activeStepId?: string | null;
  steps?: (DiscussionStepSummary & { jobId?: string | null })[];
};
export type WorkSignal = {
  roleId?: string;
  queuedRoles?: string[];
  label: string;
  phase: "running" | "approval" | "waiting" | "stopped";
};

export function isPlanReview(plan: PlanSummary, discussion: DiscussionSummary) {
  return plan.reviewDiscussionId === discussion.id && plan.taskId === discussion.taskId &&
    plan.roundId === discussion.roundId && plan.candidateId === discussion.candidateId;
}

// API @mentions have no discussion card. Match the visible queue to visible
// requests by identity, never by name, timestamps, prompt or the selected chat.
export function chatActivity(state: State) {
  const result = new Map<string, WorkSignal>();
  const project = state.workspaceBinding?.projectId;
  if (!project || !state.bound || state.workspaceMode === "restored-read-only") return result;
  const jobs = state.queue?.filter(job => job.projectId === project && job.agentRequestId &&
    ["running", "starting", "queued"].includes(job.state));
  if (!jobs?.length) return result;
  type Request = NonNullable<State["agentRequests"]>[number] & {
    conversationId?: string | null; projectId?: string; purpose?: string; requestId?: string;
  };
  const requests = new Map<string, Request>(state.agentRequests?.map(r => [r.id, r]));
  const pending = new Set(state.agentApprovals?.filter(a => a.state === "pending").map(a => a.jobId));
  const queue = new Map<string, Set<string>>();
  const rank = { approval: 0, running: 1, waiting: 2, stopped: 3 };
  for (const job of jobs) {
    const request = requests.get(job.agentRequestId!);
    if (!request?.conversationId || request.purpose !== "planning" ||
        (request.projectId && request.projectId !== project) ||
        request.taskId !== job.taskId || request.roundId !== job.roundId ||
        (request.requestId && !request.requestId.startsWith("chat-mention-req:"))) continue;
    const roleId = request.roleId;
    if (job.state === "queued") {
      const members = queue.get(request.conversationId) ?? new Set<string>();
      members.add(roleId);
      queue.set(request.conversationId, members);
    }
    const signal: WorkSignal = pending.has(job.id) ? { roleId, phase: "approval", label: "等待确认" }
      : job.state === "running" ? { roleId, phase: "running", label: "正在回复" }
      : { roleId, phase: "waiting", label: job.state === "queued" ? "已排队" : "等待启动" };
    const current = result.get(request.conversationId);
    if (!current || rank[signal.phase] < rank[current.phase]) result.set(request.conversationId, signal);
  }
  for (const [id, queued] of queue) {
    const current = result.get(id);
    if (current?.roleId) {
      queued.delete(current.roleId);
      if (queued.size) current.queuedRoles = [...queued];
    }
  }
  return result;
}

// Only already-scoped records may create signals. A job on its own says
// nothing about the open chat. Never carry tool details into the timeline.
export function timelineActivity(input: {
  discussions: Discussion[];
  rounds: DevelopmentRoundSummary[];
  builds: DirectBuildItem[];
  plans: PlanSummary[];
  jobs?: QueueJob[];
  approvals?: AgentApprovalSummary[];
  projectId: string;
}) {
  const signals = new Map<string, WorkSignal>();
  const jobs = new Map(input.jobs?.map(job => [job.id, job]));
  const pending = new Set(input.approvals?.filter(a => a.state === "pending").map(a => a.jobId));
  function describe(key: string, work: { taskId: string; roundId: string }, roleId: string | undefined,
    jobId: string | null | undefined, fallback: string | null | undefined, label: string) {
    const job = jobId && jobs.get(jobId);
    if (job && (job.projectId !== input.projectId || job.taskId !== work.taskId || job.roundId !== work.roundId)) return;
    const state = job ? job.state : fallback;
    const set = (phase: WorkSignal["phase"], label: string) => signals.set(key, { phase, label, roleId });
    if (state === "queued") set("waiting", "已排队");
    else if (state === "starting" || state === "reserved") set("waiting", "等待启动");
    else if (state === "cancelled") set("stopped", "已取消");
    else if (state === "succeeded") set("stopped", "等待结果更新");
    else if (state === "failed" || state === "timed_out") set("stopped", "执行未完成");
    else if (state !== "running") set("stopped", "等待状态更新");
    else if (jobId && pending.has(jobId)) set("approval", "等待确认");
    else set("running", label);
  }
  for (const d of input.discussions) {
    if (d.state !== "running") continue;
    const step = d.steps?.find(s => s.id === d.activeStepId);
    if (!step || !d.participantRoleIds.includes(step.roleId) || step.resultMessageId) continue;
    const review = input.plans.some(p => p.state === "review_pending" && isPlanReview(p, d));
    describe("disc:" + d.id, d, step.roleId, step.jobId, step.state, review ? "正在审核方案" : "正在回复");
  }
  const parents = new Set(input.rounds.map(r => r.parentRoundId));
  for (const r of input.rounds) {
    if (parents.has(r.id) || r.supersededByPlanId || r.applyHistory ||
        r.closure?.status === "complete" || r.closure?.status === "blocked") continue;
    if (r.state === "running" || r.state === "dispatched") {
      describe("round:" + r.id, r, r.manifest?.implementationRoleId, r.jobId, r.jobState ?? r.state, "正在按方案修改副本");
    } else if (r.state === "verifying") {
      // jobState belongs to the implementation. Never use it for a review.
      // The loop persists reviewJobId only once the reviewer has finished.
      const review = r.reviewJobId ?? input.jobs?.find(job => job.requestId === "dev-verify-job-" + r.id)?.id;
      if (review) describe("round:" + r.id, r, r.manifest?.reviewRoleId, review, r.state, "正在独立验收");
    }
  }
  for (const b of input.builds) {
    if (b.state !== "running" || b.supersededByPlanId || b.applyHistory) continue;
    describe("direct-build:" + b.id, b, b.roleId, b.jobId, b.jobId ? b.state : "reserved", "正在修改副本");
  }
  return signals;
}
