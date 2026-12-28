import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { summarizeWork } from "../../packages/graph/work-summary.ts";
import { boardFilePaths } from "../../apps/local-server/board-file-paths.ts";
import { outcomeIndex } from "../../apps/web/src/features/review/outcomeIndex.ts";
import type { State } from "../../apps/web/src/types.ts";
import { awayItems, awaySnapshot } from "../../apps/web/src/features/away/awayItems.ts";
import { reviewNeighbors, reviewQueue } from "../../apps/web/src/features/review/reviewQueue.ts";
import { boardRows, matchRows } from "../../apps/web/src/features/tasks/boardRows.ts";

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

test("away snapshots compare work identity and outcomes only; live progress and missing rows are quiet", () => {
  const [ready] = query({ direct: [direct] });
  const state = { bound: true, workSummary: [ready] };
  const before = awaySnapshot(state);
  assert.deepEqual(before, { "task:d": "direct:direct:review" });
  const refreshed = { ...state, workSummary: [{ ...ready, title: "new title", detail: "private text", updatedAt: "later" }] };
  assert.deepEqual(awaySnapshot(refreshed), before);
  assert.deepEqual(awayItems(refreshed, before), []);
  assert.deepEqual(awaySnapshot({ bound: true, workSummary: [
    { ...ready, taskId: "private/title" }, { ...ready, id: "C:\\credentials.txt" }, ready,
  ] }), before);
  assert.deepEqual(awayItems({ bound: true, workSummary: [] }, before), []);
  const live = { bound: true, workSummary: query({ plans: [{ ...plan, state: "draft" }],
    direct: [{ ...direct, state: "running" }], jobs: [{ ...job, state: "queued" }] }) };
  assert.deepEqual(awayItems(live, {}), []);
  assert.deepEqual(Object.entries(awaySnapshot(live)),
    Object.entries(awaySnapshot({ ...live, workSummary: [...live.workSummary].reverse() })));
  const [change] = awayItems(state, awaySnapshot(live));
  assert.equal(change.category, "review");
  assert.equal(change.work, ready);
  assert.equal(change.key, "task:d");
  assert.match(change.detail, /尚未独立验收/);
});

test("away picks the newest result from the same task, independent of ordering and UUID order", () => {
  const [base] = query({ plans: [plan], rounds: [round] });
  const prior = { ...base, id: "a-older" };
  const fresh = { ...base, id: "z-newer", updatedAt: "2026-12-19T01:00:00Z" };
  const before = awaySnapshot({ bound: true, workSummary: [prior] });
  for (const order of [[prior, fresh], [fresh, prior]]) {
    const changes = awayItems({ bound: true, workSummary: order }, before);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].work, fresh);
    assert.match(changes[0].detail, /独立验收通过/);
  }
  const tied = { ...fresh, updatedAt: prior.updatedAt };
  assert.deepEqual(awaySnapshot({ bound: true, workSummary: [prior, tied] }),
    awaySnapshot({ bound: true, workSummary: [tied, prior] }));
  const obsolete = { ...fresh, supersededByPlanId: "new-plan" };
  assert.deepEqual(awayItems({ bound: true, workSummary: [obsolete] }, before), []);
});

test("away prioritizes problems, returns only current review paths and never displays raw diagnostics", () => {
  const secret = "provider log with secret-token and C:\\private.txt";
  const workSummary = query({
    plans: [plan, { ...plan, planId: "approval", taskId: "approve", state: "awaiting_user" }],
    rounds: [{ ...round, state: "failed", failureReason: secret }],
    direct: [direct, { ...direct, id: "no-changes", taskId: "empty", changedFilesCount: 0 }],
  });
  const state = { bound: true, workSummary, taskFilePaths: {
    direct: { updatedAt: direct.updatedAt, paths: ["src/app.ts", "src/app.ts"] },
    "no-changes": { updatedAt: direct.updatedAt, paths: ["stale.ts"] },
  } };
  const items = awayItems(state, {});
  assert.deepEqual(items.map(item => item.category), ["blocked", "review", "attention", "done"]);
  assert.deepEqual(items.map(item => item.paths), [[], ["src/app.ts"], [], []]);
  assert.doesNotMatch(JSON.stringify(awaySnapshot(state)), /private|secret|app\.ts|2026|阅读页/);
  for (const { label, detail } of items) assert.doesNotMatch(label + detail, /secret|private/);
  const stale = { ...state, taskFilePaths: { direct: { updatedAt: "stale", paths: ["old.ts"] } } };
  assert.deepEqual(awayItems(stale, {})[1].paths, []);
});

test("away explains known quick-change failures without ever echoing diagnostic text", () => {
  const privateLog = "provider raw log sk-secret123 C:\\private.txt";
  const failed = (errorMessage: string) => ({ bound: true, workSummary: query({
    direct: [{ ...direct, state: "failed", errorMessage: errorMessage + " " + privateLog }],
  }) });
  for (const [raw, expected] of [
    ["agy turn timed out after 60000ms", "响应超时，请稍后重试。"],
    ["构建执行失败（状态：timed_out）", "响应超时，请稍后重试。"],
    ["DSH turn failed (TRANSPORT)", "无法连接 DeepSeek，请检查网络后重试。"],
    ["DSH turn failed (AUTH)", "DeepSeek 未通过身份验证，请检查 API Key。"],
    ["unexpected error", "快速修改未完成，请查看原对话。"],
  ]) {
    const state = failed(raw);
    const [item] = awayItems(state, {});
    assert.equal(item.category, "blocked");
    assert.equal(item.detail, expected);
    assert.deepEqual(awaySnapshot(state), { "task:d": "direct:direct:failed" });
  }
  const build = { ...direct, state: "failed" as const, projectId: "p", candidateId: "c", messageId: "m", roleId: "r",
    summaryMessageId: null, files: [], createdAt: direct.updatedAt, errorMessage: "timeout " + privateLog };
  const fallback = failed("unexpected error");
  assert.match(awayItems({ ...fallback, directBuilds: [build] }, {})[0].detail, /超时/);
  assert.equal(awayItems({ ...fallback, directBuilds: [{ ...build, updatedAt: "stale" }] }, {})[0].detail,
    "快速修改未完成，请查看原对话。");
});

test("away distinguishes partial writes and rollback from adoption, skipping discarded revisions", () => {
  const build = (status: string) => ({ bound: true, workSummary: query({
    direct: [{ ...direct, state: "applied", applyHistory: { status } }],
  }) });
  const adopted = awaySnapshot(build("available"));
  assert.equal(awayItems(build("partial"), adopted)[0].category, "blocked");
  assert.equal(awayItems(build("reverted"), adopted)[0].label, "已回退");
  assert.deepEqual(awayItems(build("available"), adopted), []);
  assert.deepEqual(awayItems({ bound: true, workSummary: query({
    direct: [{ ...direct, state: "discarded" }], plans: [{ ...plan, state: "rejected" }],
  }) }, {}), []);
});

test("review queue preserves filtered board order and each matched file, not the whole project", () => {
  const workSummary = query({ direct: [
    { ...direct, id: "a" }, { ...direct, id: "b", taskId: "other" }, { ...direct, id: "c", taskId: "third" },
  ] });
  const board = boardRows({ bound: true, workSummary, taskFilePaths: {
    a: { updatedAt: direct.updatedAt, paths: ["docs/a.md", "src/one.ts"] },
    b: { updatedAt: direct.updatedAt, paths: ["docs/b.md"] },
    c: { updatedAt: direct.updatedAt, paths: ["src/two.ts"] },
  } });
  const rows = matchRows(board, "SRC\\", "attention").reverse();
  assert.deepEqual(reviewQueue([...rows, ...rows]), [
    { key: "direct:c", kind: "direct", id: "c", taskId: "third", title: "最初要求", initialPath: "src/two.ts" },
    { key: "direct:a", kind: "direct", id: "a", taskId: "d", title: "最初要求", initialPath: "src/one.ts" },
  ]);
  assert.deepEqual(reviewQueue(matchRows(board, "", "done")), []);
});

test("review queue excludes historical and blocked records even when the full review remains available", () => {
  const work = query({ direct: [
    direct, { ...direct, id: "superseded", supersededByPlanId: "p2" },
    { ...direct, id: "empty", changedFilesCount: 0 }, { ...direct, id: "unknown", statsAvailable: false },
    { ...direct, id: "partial", applyHistory: { status: "partial" } },
    { ...direct, id: "rollback", applyHistory: { status: "reverted" } },
    { ...direct, id: "applied", state: "applied" },
  ], plans: [plan], rounds: [
    { ...round, id: "conflict", state: "apply_conflict" }, { ...round, id: "failed", state: "failed" },
    { ...round, id: "closed", closure: { status: "complete" } }, { ...round, id: direct.id },
  ] });
  const items = [...work, { ...work[0], id: "hidden", review: false },
    { ...work[0], id: "outdated", supersededByPlanId: "p2" }, { ...work[0], id: "hidden-kind", kind: "plan" as const }];
  const queue = reviewQueue(items.map(item => ({ item, title: "看板标题" })));
  assert.deepEqual(queue.map(row => row.key), ["direct:direct", "round:direct"]);
  assert.equal(queue[1].title, "看板标题");
  assert.equal(reviewNeighbors(queue, queue[1], work)?.previous, queue[0]);
});

test("review neighbors keep the processed anchor and skip stale, missing, unrelated and new tasks without wrapping", () => {
  const work = query({ direct: ["a", "b", "c", "d", "e"].map(id => ({ ...direct, taskId: "task-" + id, id })) });
  const queue = reviewQueue(work.map(item => ({ item, title: item.title })));
  const [a, b, c, d, e] = queue;
  assert.deepEqual(reviewNeighbors(queue, a, work),
    { ordinal: 1, size: 5, pendingCount: 5, position: 1, total: 5, next: b });
  assert.deepEqual(reviewNeighbors(queue, e, work),
    { ordinal: 5, size: 5, pendingCount: 5, position: 5, total: 5, previous: d });
  const changed = [work[4], { ...work[3], taskId: "different" }, { ...work[1], label: "写入未完成" },
    { ...work[2], id: "replacement" }, work[0]];
  const expected = { ordinal: 3, size: 5, pendingCount: 2, position: 2, total: 3, previous: a, next: e };
  assert.deepEqual(reviewNeighbors(queue, c, changed), expected);
  assert.deepEqual(reviewNeighbors(queue, c, [...changed, { ...work[2], group: "done", label: "已采纳" }]), expected);
  assert.deepEqual(reviewNeighbors(queue, c, [...changed, { ...work[2], taskId: "other" }]), expected);
  assert.deepEqual(reviewNeighbors(queue, c, []), { ordinal: 3, size: 5, pendingCount: 0, position: 1, total: 1 });
  assert.equal(reviewNeighbors(queue, { kind: "round", id: c.id }, work), undefined);
  assert.equal(reviewNeighbors(queue, { kind: "direct", id: "replacement" }, changed), undefined);
});

test("continuous review keeps the original ordinal through the last decision", () => {
  const builds = ["a", "b", "c"].map(id => ({ ...direct, id, taskId: "task-" + id }));
  const state = (applied: number) => query({
    direct: builds.map((build, index) => index < applied ? { ...build, state: "applied" } : build),
  });
  const queue = reviewQueue(boardRows({ bound: true, workSummary: state(0) }));
  const [a, b, c] = queue;
  // Reading the last item first does not complete the previous ones.
  assert.deepEqual(reviewNeighbors(queue, c, state(0)),
    { ordinal: 3, size: 3, pendingCount: 3, position: 3, total: 3, previous: b });
  assert.deepEqual(reviewNeighbors(queue, a, state(1)),
    { ordinal: 1, size: 3, pendingCount: 2, position: 1, total: 3, next: b });
  assert.deepEqual(reviewNeighbors(queue, b, state(1)),
    { ordinal: 2, size: 3, pendingCount: 2, position: 1, total: 2, next: c });
  assert.deepEqual(reviewNeighbors(queue, c, state(2)),
    { ordinal: 3, size: 3, pendingCount: 1, position: 1, total: 1 });
  assert.deepEqual(reviewNeighbors(queue, c, state(3)),
    { ordinal: 3, size: 3, pendingCount: 0, position: 1, total: 1 });
});

test("conflicting task identities or eligibility cannot revive an earlier review on refresh", () => {
  const work = query({ direct: ["a", "b", "c"].map(id => ({ ...direct, taskId: "task-" + id, id })) });
  const queue = reviewQueue(boardRows({ bound: true, workSummary: work }));
  const [a, , c] = queue;
  const expected = { ordinal: 1, size: 3, pendingCount: 2, position: 1, total: 2, next: c };
  for (const changed of [{ taskId: "unrelated" }, { review: false }, { supersededByPlanId: "new-plan" }]) {
    const replacement = { ...work[1], ...changed };
    assert.deepEqual(reviewNeighbors(queue, a, [replacement, ...work]), expected);
    assert.deepEqual(reviewNeighbors(queue, a, [...work, replacement]), expected);
  }
  assert.equal(reviewNeighbors(queue, a, [...work, ...work])?.pendingCount, 3);
});

function outcomes(): State {
  const local = { ...direct, state: "ready" as const, roleId: "impl", projectId: "p", messageId: "message",
    candidateId: "copy", summaryMessageId: null, errorMessage: null, createdAt: direct.updatedAt,
    files: [{ path: "src/Notes.ts", additions: 1, deletions: 0, status: "modified" as const }] };
  const remote = { ...direct, id: "remote", taskId: "elsewhere", conversationId: "elsewhere" };
  const previous = { ...remote, id: "done", state: "applied" };
  const verified = { ...round, id: local.id };
  const work = query({ direct: [local, remote, previous], rounds: [verified], plans: [plan] });
  return {
    bound: true, workSummary: [...work, ...work], directBuilds: [local],
    workspaceBinding: { epoch: 1, instanceId: "sample", projectId: "p", workspaceMode: "read-write", root: "D:\\work" },
    taskFilePaths: {
      remote: { taskId: remote.taskId, updatedAt: remote.updatedAt, paths: ["src\\notes.ts", "src\\notes.ts", "test.ts"] },
      done: { updatedAt: direct.updatedAt, paths: ["old.ts"] },
      hidden: { updatedAt: direct.updatedAt, paths: ["private.ts"] },
    },
    developmentRounds: [{ ...verified, state: "verified", projectId: "p", parentRoundId: null, version: 1,
      fingerprint: "f", planFingerprint: "f", candidateId: "candidate", revision: 1, writePermission: false,
      manifestHash: "h", agentRequestId: null, reviewJobId: null, reviewSessionId: null, implementationSessionId: null,
      submission: { runId: "run", manifestHash: "h", success: true,
        files: [{ path: "SRC/notes.ts", operation: "modify", sha256: "sample" }] },
      checks: [], conflicts: [], appliedPaths: [], summaryPath: null, failureReason: null, createdAt: verified.updatedAt }],
  };
}

test("outcomes count actual visible decisions once, preserving each proposal's original path", () => {
  const state = outcomes();
  const index = outcomeIndex(state);
  assert.equal(index.incomplete, false);
  assert.equal(index.tasks.size, 3);
  assert.deepEqual([...index.files.keys()], ["src/notes.ts", "test.ts"]);
  assert.deepEqual(index.files.get(index.pathKey("Src/NOTES.ts"))?.items, [
    { key: "direct:direct", path: "src/Notes.ts" },
    { key: "direct:remote", path: "src\\notes.ts" },
    { key: "round:direct", path: "SRC/notes.ts" },
  ]);
  const unix = outcomeIndex({ ...state, workspaceBinding: { ...state.workspaceBinding!, root: "/home/project" } });
  assert.equal(unix.files.size, 4);
  assert.equal(outcomeIndex({ ...state, bound: false }).tasks.size, 0);
});

test("stale or ambiguous outcomes never attach paths from other tasks, past decisions or queue snapshots", () => {
  const state = outcomes();
  state.directBuilds![0].taskId = "other";
  state.taskFilePaths!.direct = { updatedAt: direct.updatedAt, paths: ["stale.ts"] };
  state.developmentRounds![0].updatedAt = "earlier";
  state.taskFilePaths!.remote.taskId = "other";
  const stale = outcomeIndex(state);
  assert.equal(stale.files.size, 0);
  assert.equal(stale.incomplete, true);
  assert.ok(boardRows(state).filter(row => row.item.group === "attention").every(row => !row.paths.length));

  const fresh = outcomes();
  const item = fresh.workSummary!.find(work => work.id === "remote")!;
  for (const changed of [{ review: false }, { taskId: "unrelated" }, { updatedAt: "different" }]) {
    for (const workSummary of [[...fresh.workSummary!, { ...item, ...changed }], [{ ...item, ...changed }, ...fresh.workSummary!]]) {
      const index = outcomeIndex({ ...fresh, workSummary });
      assert.equal(index.tasks.has("direct:remote"), false);
      assert.equal(index.files.has("test.ts"), false);
      assert.equal(index.incomplete, true);
    }
  }
  fresh.taskFilePaths!.remote.paths = ["test.ts", "../private", "D:\\unrelated.ts"];
  const safe = outcomeIndex(fresh);
  assert.equal(safe.incomplete, true);
  assert.deepEqual(safe.tasks.get("direct:remote")?.paths, ["test.ts"]);
});

test("bounded owner index gives pending paths priority over history and records partial coverage", t => {
  const store = { projectId: "p", db: new DatabaseSync(":memory:") };
  t.after(() => store.db.close());
  const build = { ...direct, state: "ready" as const, files: [{ path: "src/a.ts" }] };
  const many = { ...build, id: "many", changedFilesCount: 65,
    files: Array.from({ length: 65 }, (_, i) => ({ path: "src/" + i + ".ts" })) };
  const history = Array.from({ length: 256 }, (_, i) => ({ ...build, id: "old" + i, state: "applied" as const }));
  const paths = boardFilePaths([build, many, ...history, { ...build, id: "active", conversationId: "current" }],
    "current", store, []);
  assert.equal(Object.keys(paths).length, 256);
  assert.equal(paths.active, undefined);
  assert.equal(paths.direct.incomplete, false);
  assert.equal(paths.many.paths.length, 64);
  assert.equal(paths.many.incomplete, true);
  const index = outcomeIndex({ bound: true, workSummary: query({ direct: [build, many] }), taskFilePaths: paths });
  assert.equal(index.files.size, 65);
  assert.equal(index.incomplete, true);
});

test("other-conversation headlines only recover a visible generated title from the matching public message", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE messages(id TEXT PRIMARY KEY, conversation_id, body, audience, author);" +
    "CREATE TABLE direct_builds(id TEXT PRIMARY KEY, project_id, task_id, conversation_id, message_id, updated_at)");
  const build = { ...direct, state: "ready" as const, files: [{ path: "a.ts" }] };
  const body = "新增书摘计数\r\n  只改目标文件 " + "说明".repeat(100);
  db.prepare("INSERT INTO messages VALUES ('m','source',?,'','user')").run(body);
  db.prepare("INSERT INTO direct_builds VALUES ('direct','p','d','source','m',?)").run(direct.updatedAt);
  const label = "Direct Build: " + body.replace(/\s+/g, " ").slice(0, 60);
  const read = (title = label) => boardFilePaths([build], "elsewhere", { db, projectId: "p" },
    [{ kind: "task", id: build.taskId, label: title, synthetic: true, state: "draft" }]).direct;
  assert.equal(read().headline, "新增书摘计数");
  assert.doesNotMatch(JSON.stringify(read()), /只改目标文件|说明/);
  assert.equal(read("Direct Build: 新增书摘计数 手写标题").headline, undefined);
  db.exec("UPDATE messages SET audience='impl'");
  assert.equal(read().headline, undefined);
  db.exec("UPDATE messages SET audience='', conversation_id='other'");
  assert.equal(read().headline, undefined);
  db.exec("UPDATE messages SET conversation_id='source'; UPDATE direct_builds SET task_id='other'");
  assert.equal(read().headline, undefined);
});
