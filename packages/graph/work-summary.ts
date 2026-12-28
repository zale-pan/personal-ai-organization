// The caller filters records and links for the viewer. A conversation link
// supplies navigation only; it never creates another copy of a work item.
export type WorkGroup = "attention" | "running" | "queued" | "planned" | "done";
export interface WorkSummary {
  kind: "plan" | "round" | "direct" | "task" | "job" | "discussion";
  id: string;
  title: string;
  taskId: string;
  roundId?: string;
  conversations: string[];
  group: WorkGroup;
  label: string;
  detail: string;
  updatedAt: string;
  review?: boolean;
  supersededByPlanId?: string;
  jobId?: string;
}
type Plan = {
  planId: string; version: number; taskId: string; roundId: string; title: string; state: string;
  updatedAt: string; reviewDiscussionId?: string | null; sourceMessageId?: string | null;
};
type Review = {
  supersededByPlanId?: string;
  applyHistory?: { status: string } | null;
};
type Round = Review & {
  id: string; planId: string; planVersion: number; taskId: string; roundId: string;
  projectId?: string; reviewSessionId?: string | null; submission?: unknown;
  state: string; jobId?: string | null; reviewJobId?: string | null; parentRoundId?: string | null;
  jobState?: string | null; updatedAt: string; failureReason?: string | null;
  closure?: { status: string } | null;
};
type Job = {
  id: string; taskId: string; roundId: string; state: string; updatedAt?: string; backend: string;
  projectId?: string; unknownLiveCleared?: boolean; unknownAcknowledged?: boolean;
};
type Direct = Review & {
  id: string; taskId: string; roundId: string; conversationId: string; roleName: string;
  jobId?: string | null; state: string; updatedAt: string; changedFilesCount: number;
  statsAvailable?: boolean;
  errorMessage?: string | null;
};
type Discussion = {
  id: string; taskId: string; roundId: string; state: string; completedTurns: number; maxTurns: number;
  updatedAt?: string; triggerMessageId?: string | null; blockedReason?: string | null;
  activeStepId?: string | null; steps?: { id: string; jobId: string | null }[];
};
type Status = [WorkGroup, string];
const planStatus: Record<string, Status> = {
  draft: ["planned", "方案草稿"], review_pending: ["running", "审核方案中"],
  awaiting_user: ["attention", "待批准"], approved: ["attention", "待实施"], rejected: ["done", "已驳回或放弃"],
};
const roundStatus: Record<string, Status> = {
  frozen: ["attention", "待实施"], dispatched: ["running", "实施中"], running: ["running", "实施中"],
  submitted: ["attention", "待验收"], verifying: ["running", "独立验收中"], verified: ["attention", "待采纳"],
  applying: ["running", "正在写入"], applied: ["done", "已采纳"], apply_conflict: ["attention", "写入冲突"],
  failed: ["attention", "待修正"], unknown: ["attention", "待核实"],
};
const directStatus: Record<string, Status> = {
  running: ["running", "修改中"], ready: ["attention", "待采纳"], applied: ["done", "已采纳"],
  failed: ["attention", "修改失败"], discarded: ["done", "已放弃"],
};
const unknown: Status = ["attention", "待核实"];
const queueHint = "当前项目串行执行，等待前面的工作完成";
const revisionHint = "原候选已保留，后续以返修方案为准";
const rank = { attention: 0, running: 1, queued: 2, planned: 3, done: 4 };

function reviewStatus(review: Review): Status | undefined {
  if (review.applyHistory?.status === "reverted") return ["done", "已回退"];
  if (review.applyHistory?.status === "partial") return ["attention", "写入未完成"];
  if (review.supersededByPlanId) return ["done", "已转返修"];
}

// A review is a separate execution. Never target the implementation job if
// the review is hidden or missing. Consent alone is not proof of process exit.
export function roundInterruption(round: Round, lookup: (id: string) => Job | undefined, acknowledged?: Set<string>) {
  if (round.state !== "unknown" && round.state !== "dispatched") return;
  if (round.supersededByPlanId || round.closure?.status === "complete") return;
  const id = round.reviewJobId || round.reviewSessionId || round.submission ? round.reviewJobId : round.jobId;
  if (!id) return;
  const job = lookup(id);
  if (!job || job.id !== id || job.state !== "interrupted_unknown" ||
      job.projectId !== round.projectId || job.taskId !== round.taskId || job.roundId !== round.roundId) return;
  const cleared = job.unknownLiveCleared === true;
  const settled = cleared && (job.unknownAcknowledged === true || acknowledged?.has(id) === true);
  return { id, cleared, settled, label: settled ? "中断已确认 · 待收尾" : cleared ? "待确认中断" : "待核实" };
}

function roundStage(round: Round, jobState?: string | null, interruption?: ReturnType<typeof roundInterruption>): Status {
  const status = reviewStatus(round);
  if (status) return status;
  if (round.closure?.status === "complete") return ["done", "已收尾"];
  if (round.closure?.status === "blocked") return ["attention", "收尾受阻"];
  if (interruption) return ["attention", interruption.label];
  if (round.state === "dispatched" || round.state === "running") {
    if (jobState === "queued") return ["queued", "等待实施"];
    if (jobState === "succeeded") return ["attention", "待提交验收"];
    if (jobState === "interrupted_unknown") return unknown;
    if (jobState === "failed" || jobState === "timed_out") return ["attention", "待修正"];
  }
  if (round.state === "verifying" && jobState === "queued") return ["queued", "等待验收"];
  if (jobState === "cancelled" && ["failed", "dispatched", "running"].includes(round.state)) {
    return ["done", "已取消"];
  }
  return roundStatus[round.state] ?? unknown;
}

function directStage(build: Direct, jobState?: string): Status {
  const status = reviewStatus(build);
  if (status) return status;
  if (build.state === "ready" && build.statsAvailable === false) return unknown;
  if (build.state === "ready" && build.changedFilesCount === 0) return ["done", "没有文件变更"];
  if (build.state === "running" && jobState === "queued") return ["queued", "等待修改"];
  if (["running", "failed"].includes(build.state) && jobState === "cancelled") return ["done", "已取消"];
  return directStatus[build.state] ?? unknown;
}

export function summarizeWork(input: {
  graph: { nodes: { id: string; kind: string; label: string; synthetic: boolean; state: string }[];
    taskConversations: Record<string, string[]> };
  plans: Plan[]; rounds: Round[]; jobs: Job[]; direct: Direct[]; discussions: Discussion[];
  conversations: { id: string; title: string }[];
  messageConversations: Map<string, string>;
  queueAcknowledgedIds?: string[];
  includeUnlinked: boolean;
}): WorkSummary[] {
  const work: WorkSummary[] = [];
  const latest = new Map<string, Plan>();
  const parents = new Set(input.rounds.map(r => r.parentRoundId));
  const jobs = new Map(input.jobs.map(j => [j.id, j]));
  const acknowledged = new Set(input.queueAcknowledgedIds);
  const handled = new Set(acknowledged);
  const reviewDiscussions = new Set(input.plans.map(p => p.reviewDiscussionId));
  const discussionJobs = new Map<string, Job>();
  // The graph excludes internal project discussion containers. Do not turn
  // ordinary chat or its queue entries into project tasks.
  const titles = new Map(input.graph.nodes.filter(n => n.kind === "task").map(n => [n.id, n.label]));
  const conversationsById = new Map(input.conversations.map(c => [c.id, c.title]));
  const links = (id: string, message?: string | null) => {
    const source = message && input.messageConversations.get(message);
    return [...new Set([...(source ? [source] : []), ...(input.graph.taskConversations[id] ?? [])])];
  };
  for (const p of input.plans) {
    if ((latest.get(p.planId)?.version ?? -1) < p.version) latest.set(p.planId, p);
  }
  for (const discussion of input.discussions) {
    for (const step of discussion.steps ?? []) {
      if (!step.jobId) continue;
      handled.add(step.jobId);
      const job = jobs.get(step.jobId);
      if (job && discussion.activeStepId === step.id) discussionJobs.set(discussion.id, job);
    }
  }
  const represented = new Set<string>();
  for (const r of input.rounds) {
    if (r.jobId) handled.add(r.jobId);
    if (r.reviewJobId) handled.add(r.reviewJobId);
    const p = latest.get(r.planId);
    if (!p || p.version !== r.planVersion || parents.has(r.id)) continue;
    represented.add(r.planId);
    const interruption = roundInterruption(r, id => jobs.get(id), acknowledged);
    const job = jobs.get(interruption?.id ?? (r.state === "verifying" ? r.reviewJobId : r.jobId) ?? "");
    const [group, label] = roundStage(r, job?.state ?? r.jobState, interruption);
    work.push({
      kind: "round", id: r.id, title: p.title, taskId: r.taskId, roundId: r.roundId, jobId: job?.id,
      conversations: links(r.taskId, p.sourceMessageId), group, label, updatedAt: r.updatedAt,
      detail: r.supersededByPlanId ? revisionHint : group === "queued" ? queueHint :
        (r.failureReason || "方案 v" + p.version),
      supersededByPlanId: r.supersededByPlanId,
      review: ["verified", "failed", "apply_conflict", "applied"].includes(r.state),
    });
  }
  for (const p of latest.values()) {
    if (represented.has(p.planId)) continue;
    const job = discussionJobs.get(p.reviewDiscussionId ?? "");
    const [group, label]: Status = p.state === "review_pending" && job?.state === "queued"
      ? ["queued", "等待审核"] : planStatus[p.state] ?? unknown;
    work.push({
      kind: "plan", id: p.planId, title: p.title, taskId: p.taskId, roundId: p.roundId, jobId: job?.id,
      group, label, updatedAt: p.updatedAt, conversations: links(p.taskId, p.sourceMessageId),
      detail: group === "queued" ? queueHint : "方案 v" + p.version,
    });
  }
  for (const d of input.direct) {
    if (d.jobId) handled.add(d.jobId);
    const job = jobs.get(d.jobId ?? "");
    const [group, label] = directStage(d, job?.state);
    work.push({
      kind: "direct", id: d.id, taskId: d.taskId, roundId: d.roundId, jobId: job?.id, group, label,
      title: conversationsById.get(d.conversationId) || "快速修改",
      conversations: [d.conversationId], updatedAt: d.updatedAt, supersededByPlanId: d.supersededByPlanId,
      review: ["ready", "applied"].includes(d.state) &&
        (d.changedFilesCount > 0 || d.statsAvailable === false || !!d.applyHistory || !!d.supersededByPlanId),
      detail: d.supersededByPlanId ? revisionHint : group === "queued" ? queueHint :
        (d.errorMessage || d.roleName + " · 快速修改" + (d.statsAvailable === false ? " · 暂时无法核对改动"
          : d.changedFilesCount > 0 ? " · " + d.changedFilesCount + " 个文件" : "")),
    });
  }
  for (const d of input.discussions) {
    if (!titles.has(d.taskId) || reviewDiscussions.has(d.id) || ["completed", "cancelled"].includes(d.state)) continue;
    const conversations = links(d.taskId, d.triggerMessageId);
    const job = discussionJobs.get(d.id);
    const [group, label]: Status = job?.state === "queued" ? ["queued", "等待讨论"]
      : d.state === "running" ? ["running", "讨论中"] : ["attention", "讨论待处理"];
    work.push({
      kind: "discussion", id: d.id, taskId: d.taskId, roundId: d.roundId, jobId: job?.id, conversations,
      title: conversationsById.get(conversations[0]) || titles.get(d.taskId) || "成员讨论",
      group, label, updatedAt: d.updatedAt ?? "",
      detail: group === "queued" ? queueHint : d.blockedReason || ("已完成 " + d.completedTurns + " / " + d.maxTurns + " 轮"),
    });
  }
  for (const j of input.jobs) {
    if (!titles.has(j.taskId) || handled.has(j.id) ||
        !["queued", "starting", "running", "interrupted_unknown"].includes(j.state)) continue;
    const [group, label]: Status = j.state === "queued" ? ["queued", "已排队"]
      : j.state === "interrupted_unknown" ? unknown : ["running", "执行中"];
    work.push({
      kind: "job", id: j.id, jobId: j.id, taskId: j.taskId, roundId: j.roundId, group, label, updatedAt: j.updatedAt ?? "",
      title: titles.get(j.taskId) || "执行任务", conversations: links(j.taskId), detail: group === "queued" ? queueHint : j.backend,
    });
  }
  if (input.includeUnlinked) {
    const displayed = new Set(work.map(w => w.taskId));
    const linked = new Set([...input.discussions.map(d => d.taskId), ...input.plans.map(p => p.taskId)]);
    for (const [id, title] of titles) {
      if (displayed.has(id) || (!links(id).length && linked.has(id))) continue;
      work.push({
        kind: "task", id, taskId: id, title, group: "planned", label: "已登记",
        detail: "查看任务关系与历史轮次", conversations: links(id), updatedAt: "",
      });
    }
  }
  return work.sort((a, b) => rank[a.group] - rank[b.group] || b.updatedAt.localeCompare(a.updatedAt));
}
