import assert from "node:assert/strict";
import test from "node:test";
import type { State } from "../../apps/web/src/types.ts";
import type { WorkSummary } from "../../packages/graph/work-summary.ts";
import { inboxCategory, inboxKeys, inboxScope, parseUntil, wakeAt } from "../../apps/web/src/features/tasks/inboxTriage.ts";

const work: WorkSummary = {
  kind: "round", id: "first", taskId: "task", roundId: "round", jobId: "job",
  updatedAt: "2026-12-20T08:00:00Z", label: "待采纳", group: "attention", review: true,
  title: "正文", detail: "执行命令 ./private.txt", conversations: ["one"],
};
const binding = { root: "/private/work", projectId: "project", epoch: 2, instanceId: "host", workspaceMode: "read-write" as const };
const state: State = { bound: true, workspaceMode: "read-write", workspaceBinding: binding,
  workspace: { projectId: "project", name: "private", dataPath: "/private/data" }, workSummary: [work] };
const scope = inboxScope(state, true)!;

test("inbox classifies the required action, even for reviewable failures and unfamiliar states", () => {
  for (const label of ["待核实", "待确认中断", "中断已确认 · 待收尾", "收尾受阻", "待修正",
    "修改失败", "写入冲突", "写入未完成", "讨论待处理", "未知"]) {
    assert.equal(inboxCategory({ ...work, label }), "issues", label);
  }
  for (const label of ["待提交验收", "待验收", "待采纳"]) {
    assert.equal(inboxCategory({ ...work, label, review: false }), "review");
  }
  for (const label of ["待批准", "待实施"]) {
    assert.equal(inboxCategory({ ...work, kind: "plan", label }), "advance");
  }
});

test("inbox storage belongs to the writable owner binding, across restarts but not projects", () => {
  assert.match(scope, /^atelier:inbox:v1:[a-f0-9]{16}:$/);
  assert.equal(inboxScope(state, false), undefined);
  for (const patch of [{ bound: false }, { workSummary: undefined }, { workspaceBinding: null },
    { workspaceMode: "restored-read-only" as const }, { workspaceBinding: { ...binding, projectId: "elsewhere" } },
    { workspaceBinding: { ...binding, workspaceMode: "restored-read-only" as const } }]) {
    assert.equal(inboxScope({ ...state, ...patch }, true), undefined);
  }
  assert.equal(inboxScope({ ...state, workspaceBinding: { ...binding, epoch: 4, instanceId: "new" } }, true), scope);
  assert.notEqual(inboxScope({ ...state, workspaceBinding: { ...binding, root: "/other" } }, true), scope);
  assert.notEqual(inboxScope({ ...state, workspaceBinding: { ...binding, projectId: "other" },
    workspace: { ...state.workspace!, projectId: "other" } }, true), scope);
  assert.equal(inboxKeys(state, undefined).size, 0);
});

test("deferrals are specific to a work version and never store task text, paths or approval payloads", () => {
  const key = (item: WorkSummary, extra?: Partial<State>) =>
    inboxKeys({ ...state, ...extra, workSummary: [item] }, scope).get(item);
  const original = key(work)!;
  assert.match(original, /^atelier:inbox:v1:[a-f0-9]{16}:[a-f0-9]{16}$/);
  assert.equal(key({ ...work, title: "别名", detail: "private command", conversations: ["two"] }), original);
  for (const patch of [{ id: "retry" }, { taskId: "replacement" }, { kind: "direct" as const },
    { label: "写入冲突" }, { review: false }, { roundId: "round2" }, { jobId: "job2" },
    { updatedAt: "2026-12-20T08:00:01Z" }]) {
    assert.notEqual(key({ ...work, ...patch }), original);
  }
  assert.equal(key({ ...work, group: "running" }), undefined);
  assert.equal(key({ ...work, supersededByPlanId: "new" }), undefined);
  const plan = { ...work, kind: "plan" as const, label: "待批准", detail: "方案 v2" };
  assert.notEqual(key(plan), key({ ...plan, detail: "方案 v3" }));
  const version = (revision: number) => [{ id: work.id, revision }] as State["developmentRounds"];
  assert.notEqual(key(work, { developmentRounds: version(1) }), key(work, { developmentRounds: version(2) }));
  const other = { ...work, kind: "direct" as const };
  const keys = inboxKeys({ ...state, workSummary: [other, work], agentApprovals: [{
    id: "approval", roleId: "member", sessionId: "session", threadId: "thread", turnId: "turn",
    itemId: work.id, attempt: 1, jobId: "job", runId: "run", kind: "command", state: "pending",
    payload: { command: "secret" }, decision: null, createdAt: work.updatedAt, decidedAt: null, expiredAt: null,
  }] }, scope);
  assert.deepEqual([...keys.keys()], [other, work]);
  assert.equal(keys.get(work), original);
  assert.notEqual(keys.get(other), original);
});

test("one elapsed hour and the next local 09:00 expire exactly, including across a year boundary", () => {
  const now = new Date(2026, 11, 31, 23, 57, 20, 234).getTime();
  const after = wakeAt("hour", now);
  assert.equal(after, now + 3_600_000);
  assert.equal(wakeAt("tomorrow", now), new Date(2027, 0, 1, 9).getTime());
  assert.equal(wakeAt("tomorrow", new Date(2026, 0, 1, 5).getTime()), new Date(2026, 0, 2, 9).getTime());
  assert.equal(parseUntil(String(after), after - 1), after);
  assert.equal(parseUntil(String(after), after), undefined);
  for (const raw of ["", "3.4", "null", "{}", "1e18", "Infinity", "9999999999999999", " " + after,
    String(now - 1), String(now + 40 * 3_600_000)]) assert.equal(parseUntil(raw, now), undefined);
});
