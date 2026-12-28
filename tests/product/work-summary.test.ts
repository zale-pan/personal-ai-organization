import assert from "node:assert/strict";
import test from "node:test";
import { summarizeWork } from "../../packages/graph/work-summary.ts";

type Input = Parameters<typeof summarizeWork>[0];
const taskId = "target";
const roundId = "r1";
const plan = {
  planId: "plan", taskId, roundId, sourceMessageId: "message", title: "阅读页",
  version: 1, state: "approved", updatedAt: "2026-12-18T09:00:00Z",
};
const job = {
  id: "job", taskId, roundId, backend: "test", state: "succeeded",
};
const round = {
  id: "implementation", planId: plan.planId, planVersion: plan.version, taskId, roundId,
  jobId: job.id, state: "verified", updatedAt: "2026-12-18T09:30:00Z",
};
const direct = {
  id: "direct", taskId: "d", roundId: "d1", roleName: "开发", conversationId: "source",
  jobId: "job-2", state: "ready", changedFilesCount: 1, updatedAt: "2026-12-18T10:30:00Z",
};
const discussion = {
  id: "topic", taskId, roundId, triggerMessageId: "message", state: "running",
  completedTurns: 0, maxTurns: 3, activeStepId: "step", steps: [{ id: "step", jobId: job.id }],
};

function query(changes: Partial<Input> = {}) {
  return summarizeWork({
    graph: {
      nodes: [{ id: taskId, kind: "task", label: "阅读页", synthetic: true, state: "draft" }],
      taskConversations: { [taskId]: ["handoff", "source", "handoff"] },
    },
    plans: [], rounds: [], discussions: [], jobs: [], direct: [], includeUnlinked: false,
    conversations: [{ id: "source", title: "最初要求" }, { id: "handoff", title: "后续讨论" }],
    messageConversations: new Map([["message", "source"]]),
    ...changes,
  });
}

test("one action per round survives duplicate chat links and role filtering", () => {
  const [row, ...extras] = query({ plans: [plan], rounds: [round], jobs: [job], includeUnlinked: true });
  assert.deepEqual(extras, []);
  assert.equal(row.id, round.id);
  assert.equal(row.group, "attention");
  assert.equal(row.label, "待采纳");
  assert.equal(row.review, true);
  assert.deepEqual(row.conversations, ["source", "handoff"]);
  const [limited] = query({
    plans: [plan], rounds: [round], messageConversations: new Map(),
    graph: { nodes: [], taskConversations: { [taskId]: ["handoff"] } },
  });
  assert.deepEqual(limited.conversations, ["handoff"]);
  assert.deepEqual(query({ rounds: [round] }), []);
});

test("interrupted reviews need both a matched process check and consent before closure", () => {
  const review = { ...job, id: "review", state: "interrupted_unknown", unknownLiveCleared: true };
  const interrupted = { ...round, state: "unknown", reviewJobId: review.id };
  const input = { plans: [plan], rounds: [interrupted], jobs: [job, review], queueAcknowledgedIds: [review.id] };
  assert.equal(query(input)[0].label, "中断已确认 · 待收尾");
  assert.equal(query(input)[0].jobId, review.id);
  assert.equal(query({ ...input, queueAcknowledgedIds: [job.id] })[0].label, "待确认中断");
  assert.equal(query({ ...input, jobs: [{ ...review, unknownLiveCleared: false }] })[0].label, "待核实");
  assert.equal(query({ ...input, jobs: [{ ...review, taskId: "other" }] })[0].label, "待核实");
  assert.equal(query({ ...input, jobs: [{ ...review, id: job.id }], queueAcknowledgedIds: [job.id] })[0].label, "待核实");
  assert.equal(query({ ...input, rounds: [{ ...interrupted, closure: { status: "complete" } }] })[0].label, "已收尾");
});

test("old plans and retry parents cannot keep actionable cards or duplicate their jobs", () => {
  const rejected = { ...plan, version: 0, state: "rejected", title: "历史版本" };
  const parent = { ...round, state: "failed", failureReason: "obsolete" };
  const child = { ...round, id: "retry", jobId: "new-job", parentRoundId: round.id, state: "dispatched" };
  const rows = query({
    plans: [plan, rejected], rounds: [child, parent, { ...round, id: "old", planVersion: 0 }],
    jobs: [{ ...job, state: "interrupted_unknown" }, { ...job, id: child.jobId, state: "queued" }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, child.id);
  assert.equal(rows[0].jobId, child.jobId);
  assert.equal(rows[0].group, "queued");
  assert.match(rows[0].detail, /串行/);
  assert.doesNotMatch(JSON.stringify(rows), /obsolete|历史版本/);
});

test("job outcomes stay separate from independent verification and adoption", () => {
  for (const [state, label, group] of [
    ["succeeded", "待提交验收", "attention"], ["failed", "待修正", "attention"],
    ["cancelled", "已取消", "done"], ["timed_out", "待修正", "attention"],
    ["interrupted_unknown", "待核实", "attention"], ["queued", "等待实施", "queued"],
    ["running", "实施中", "running"],
  ]) {
    const [item] = query({
      plans: [plan], rounds: [{ ...round, state: "dispatched" }], jobs: [{ ...job, state }],
    });
    assert.deepEqual([item.label, item.group, item.review], [label, group, false]);
  }
  const [verification] = query({
    plans: [plan], rounds: [{ ...round, state: "verifying", reviewJobId: "review" }],
    jobs: [job, { ...job, id: "review", state: "queued" }],
  });
  assert.deepEqual([verification.label, verification.jobId], ["等待验收", "review"]);
});

test("completed closure, blocked closure, partial writes and reverts keep the correct next action", () => {
  for (const [state, closure, history, group, label] of [
    ["verified", "blocked", "", "attention", "收尾受阻"],
    ["verified", "complete", "", "done", "已收尾"],
    ["applied", "complete", "reverted", "done", "已回退"],
    ["apply_conflict", "blocked", "partial", "attention", "写入未完成"],
    ["failed", "pending", "", "attention", "待修正"],
    ["unknown", "pending", "", "attention", "待核实"],
  ]) {
    const [item] = query({
      plans: [plan], rounds: [{
        ...round, state, closure: { status: closure }, applyHistory: history ? { status: history } : null,
      }],
    });
    assert.deepEqual([item.group, item.label], [group, label]);
  }
  const rows = query({ direct: [
    { ...direct, applyHistory: { status: "partial" } },
    { ...direct, id: "rollback", applyHistory: { status: "reverted" } },
    { ...direct, id: "empty", changedFilesCount: 0 },
    { ...direct, id: "failed", state: "failed" },
    { ...direct, id: "dismissed", state: "discarded" },
  ] });
  assert.deepEqual(rows.filter(row => row.group === "attention").map(row => row.id), ["direct", "failed"]);
  assert.deepEqual(rows.filter(row => row.group === "done").map(row => row.label), ["已回退", "没有文件变更", "已放弃"]);
});

test("superseded direct and formal results remain readable without competing with their successor", () => {
  const successor = { ...plan, planId: "replacement", state: "awaiting_user", title: "返修" };
  const rows = query({
    plans: [plan, successor], rounds: [{ ...round, supersededByPlanId: successor.planId }],
    direct: [{ ...direct, supersededByPlanId: successor.planId }],
  });
  assert.deepEqual(rows.map(row => [row.group, row.label, row.supersededByPlanId]), [
    ["attention", "待批准", undefined], ["done", "已转返修", successor.planId], ["done", "已转返修", successor.planId],
  ]);
  assert.ok(rows.slice(1).every(row => row.review));
});

test("a failed quick-change scan is distinct from an empty change set", () => {
  const [missing, empty] = query({ direct: [
    { ...direct, changedFilesCount: 0, statsAvailable: false },
    { ...direct, id: "empty", changedFilesCount: 0, statsAvailable: true },
  ] });
  assert.deepEqual([missing.group, missing.label, missing.review], ["attention", "待核实", true]);
  assert.doesNotMatch(missing.detail, /0 个文件/);
  assert.deepEqual([empty.group, empty.label, empty.review], ["done", "没有文件变更", false]);
});

test("a queued discussion and its step appear once, review discussions belong to the plan", () => {
  const queued = { ...job, state: "queued" };
  const rows = query({ discussions: [discussion], jobs: [queued] });
  assert.deepEqual(rows.map(row => [row.kind, row.label, row.jobId]), [["discussion", "等待讨论", job.id]]);
  const review = query({
    discussions: [discussion], jobs: [queued],
    plans: [{ ...plan, reviewDiscussionId: discussion.id, state: "review_pending" }],
  });
  assert.deepEqual(review.map(row => [row.kind, row.label, row.jobId]), [["plan", "等待审核", job.id]]);
});

test("project chat containers and acknowledged interruptions never become actionable tasks", () => {
  const projects = query({
    includeUnlinked: true, discussions: [{ ...discussion, taskId: "internal" }],
    jobs: [
      { ...job, taskId: "internal", state: "running" },
      { ...job, id: "system-only", taskId: "internal", state: "queued" },
      { ...job, id: "unknown", state: "interrupted_unknown" },
    ],
    queueAcknowledgedIds: ["unknown"],
  });
  assert.deepEqual(projects.map(row => [row.kind, row.id, row.group]), [["task", taskId, "planned"]]);
  assert.deepEqual(query({ includeUnlinked: false }), []);
});
