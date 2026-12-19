import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { collectWatchTargets, executeWatchAction, watchBoard } from "../../packages/collaboration/watch-actions.ts";
import type { WatchState, WatchTarget } from "../../packages/contracts/watch.ts";
import { ModelRequestFailure } from "../../packages/execution/delegation-model/provider.ts";
import { createTempTestDir } from "./test-root.ts";
import { watchPlan } from "./fixtures/watch-plan.ts";
import type { WatchPlanRef } from "../../packages/contracts/watch.ts";

type Stub = {
  chat: Record<string, unknown>;
  decision?(targets: WatchTarget[]): Promise<object> | object;
};
const base = "/api/delegations";
const original = "请持续跟进这个项目，观察并提醒我。";
function mockProvider(stub: Stub) {
  const key = "mock-" + randomUUID();
  const decisions: WatchTarget[][] = [];
  const requests: string[] = [];
  const chatCalls: string[] = [];
  const prompts: string[] = [];
  const config = {
    env: {}, apiKey: key, baseUrl: "http://127.0.0.1:49001", maxRequests: 24,
    fetchImpl: (async (_, init) => {
      requests.push(String(init?.body));
      const req = JSON.parse(String(init?.body));
      const data = JSON.parse(req.messages.at(-1).content);
      const targets = data.targets as WatchTarget[] | undefined;
      if (targets) decisions.push(targets);
      else {
        chatCalls.push(data.messages.at(-1).content);
        prompts.push(JSON.stringify(data));
      }
      const value = targets
        ? await stub.decision?.(targets) ?? { action: "wait", reason: "等待任务变化" }
        : { reply: "已记录", ...stub.chat };
      if (value instanceof Response) return value;
      return Response.json({
        id: "mock", model: req.model, choices: [{ index: 0,
          message: { role: "assistant", content: JSON.stringify(value) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 111, completion_tokens: 35, total_tokens: 146 },
      });
    }) as typeof fetch,
  };
  return { key, decisions, chatCalls, prompts, config, requests };
}

async function fixture(t: TestContext, stub: Stub) {
  const dir = createTempTestDir("watch-http-");
  const workspace = join(dir, "project");
  const token = randomUUID();
  const { key, decisions, chatCalls, prompts, config } = mockProvider(stub);
  let host: WorkspaceHost;
  let server: Awaited<ReturnType<typeof startServer>>;
  let binding: object;
  async function request(path: string, body?: object, status = 200) {
    const res = await fetch(server.url + path, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { "x-pa-token": token, origin: server.url, "content-type": "application/json" },
    });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result).slice(0, 300));
    assert(!JSON.stringify(result).includes(key));
    return result;
  }
  const open = async (root: string) => { binding = (await request("/api/workspace", { path: root }, 201)).workspaceBinding; };
  async function launch() {
    host = { store: null, autoDiscoverEnabled: false, openAiApiConfig: { env: {} }, deepSeekApiConfig: config };
    server = await startServer(host, { token });
    await open(workspace);
  }
  const close = async () => { await server.close(); host.store?.close(); };
  t.after(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await launch();
  const common = (requestId = randomUUID()) => ({ viewerRoleId: "owner", workspaceBinding: binding, requestId });
  const chat = (content = original, id = randomUUID(), expected = 200) => request(base + "/chat", {
    ...common(id), backendId: "deepseek-api", messages: [{ role: "user", content }],
  }, expected);
  const latest = async (): Promise<WatchState | undefined> => (await request(base)).watch;
  const control = async (state: WatchState, action: string, expected = 200, requestId = randomUUID()) =>
    request(base + "/watch/" + action, { ...common(requestId), id: state.id, expectedRevision: state.revision }, expected);
  const until = async (predicate: (w: WatchState) => boolean) => {
    let state: WatchState | undefined;
    for (let i = 0; i < 180; i++) {
      state = await latest();
      if (state && predicate(state)) return state;
      await wait(50);
    }
    throw new Error("No matching watch state: " + JSON.stringify(state));
  };
  return { request, common, host: () => host, store: (): WorkspaceStore => host.store!, open, dir, workspace, config,
    decisions, chatCalls, prompts, chat, latest, control, until, restart: async () => { await close(); await launch(); } };
}

test("a project watch idles locally, wakes on actual changes, deduplicates starts and asks once", async t => {
  const env = await fixture(t, { chat: { watch: true, goal: "tampered", mode: "observe" },
    decision: targets => targets.length === 1
      ? { action: "wait", reason: "等待进展" } : { action: "ask", reason: "需要确认第二项" } });
  const id = randomUUID();
  const start = await env.chat(original, id);
  assert.equal(start.watch.goal, original);
  assert.equal(start.watch.mode, "observe");
  assert.equal((await env.chat(original, id)).watch.id, start.watch.id);
  await env.chat("different", id, 409);
  assert.equal(env.chatCalls.length, 1);
  const idle = await env.until(state => !!state.lastCheckedAt);
  assert.equal(idle.summary, "目前没有待跟进的任务。");
  assert.equal(env.decisions.length, 0);
  env.store().createDraftTask("第一个任务");
  const waiting = await env.until(state => state.summary === "等待进展");
  assert.equal(waiting.usage.requests, 1);
  assert.equal(waiting.usage.inputTokens, 111);
  assert.deepEqual(env.decisions[0][0].actions, []);
  await wait(2250);
  assert.equal(env.decisions.length, 1);
  env.store().createDraftTask("第二个任务");
  const attention = await env.until(state => state.status === "attention");
  assert.equal(attention.usage.requests, 2);
  assert.equal(attention.summary, "需要确认第二项");
  assert.equal(attention.pendingItems, undefined);
  assert.equal((await env.chat("请继续观察")).watch.id, waiting.id);
  assert.equal((await env.latest())?.goal, original);
  await env.control(waiting, "stop", 409);
  const request = randomUUID();
  assert.equal((await env.control(attention, "stop", 200, request)).status, "stopped");
  assert.equal((await env.control(attention, "stop", 200, request)).status, "stopped");
  await env.control(attention, "resume", 409);
});

test("single-item navigation is owner-only and durable, and old prompt tokens cannot open even the same task", async t => {
  let first = "";
  const env = await fixture(t, { chat: { watch: true }, decision: targets => {
    if (first) return { action: "ask", targetId: first, reason: "stale" };
    first = targets[0].id;
    return { action: "ask", reason: "请确定任务范围" };
  } });
  const task = env.store().createDraftTask("项目说明");
  await env.chat();
  const attention = await env.until(state => state.status === "attention");
  const item = attention.pendingItems?.[0];
  assert.equal(item?.kind, "task");
  assert.equal(item?.id, task.id);
  assert.equal(item?.taskId, task.id);
  assert.notEqual(first, task.id);
  assert.equal(item?.reason, attention.summary);
  await env.request(base + "?roleId=other", undefined, 403);
  assert(!JSON.stringify(await env.request("/api/state")).includes(item.reason));
  await env.restart();
  const restored = (await env.latest())!;
  assert.deepEqual(restored.pendingItems, [item]);
  assert.equal(env.decisions.length, 1);
  await env.control(restored, "resume");
  const refused = await env.until(state => state.status === "attention");
  assert.notEqual(env.decisions[1][0].id, first);
  assert(!JSON.stringify(refused).includes("stale"));
  assert.equal(refused.pendingItems, undefined);
  assert.equal((await env.control(refused, "stop")).pendingItems, undefined);
});

async function verifiedCase(t: TestContext, scenario: "targeted" | "joint" | "overlap") {
  const { config, decisions, requests } = mockProvider({ chat: { watch: true, mode: "advance" }, decision: targets => {
    if (scenario !== "targeted") {
      const next = targets.find(item => item.actions.length);
      return next ? { action: "act", targetId: next.id, operation: next.actions[0], reason: "推进第二项" }
        : { action: "ask", reason: "请核对两项修改" };
    }
    const ready = targets.find(item => item.state === "verified");
    if (ready) return { action: "ask", targetId: ready.id, reason: "请采纳第一项" };
    const next = targets.find(item => item.actions.includes("approve"));
    if (next) return { action: "act", targetId: next.id, operation: "approve", reason: "批准另一项" };
    return { action: "wait", reason: "继续跟进" };
  } });
  const { root, store, task, loop, collab, server, headers, post, host } = await watchPlan(t, { deepSeekApiConfig: config });
  for (const op of ["approve", "freeze", "dispatch", "submit", "verify"]) {
    await executeWatchAction(loop, collectWatchTargets(loop)[0], op, randomUUID(), () => {});
  }
  const verified = loop.listRounds()[0];
  assert.equal(verified.state, "verified");
  const second = store.createDraftTask("更新目录");
  const round = store.createDraftRound(second.id, "另一轮");
  writeFileSync(join(root, "other.txt"), "beta\n");
  const path = scenario === "overlap" ? "input.txt" : "other.txt";
  const candidate = await createCandidate(store, { projectId: store.projectId, taskId: second.id, roundId: round.id,
    inputs: [path], exclusions: [], operationId: randomUUID() });
  const plan = await collab.createPlan({
    requestId: randomUUID(), taskId: second.id, roundId: round.id, candidateId: candidate.candidateId,
    title: second.title, body: "PRIVATE_PLAN_BODY", paths: [{ path, operation: "modify" }],
    inputs: [{ path, hash: createHash("sha256").update(readFileSync(join(root, path))).digest("hex") }],
    acceptance: [{ id: "AC1", assertion: "[独立审查] 更新目录" }], visibility: [],
  });
  await post("/api/collaboration/plans/" + plan.planId + "/review", {
    requestId: randomUUID(), version: plan.version, fingerprint: plan.fingerprint, maxTurns: 1,
  });
  for (let i = 0; i < 300 && collab.getPlan(plan.planId).state === "review_pending"; i++) await wait(50);
  assert.equal(watchBoard(loop, {}).independent.size, scenario === "overlap" ? 0 : 1);
  assert.equal(watchBoard(loop, { taskId: task.id }).independent.size, 0);
  const list = async (): Promise<WatchState> => (await (await fetch(server.url + base, { headers })).json()).watch;
  await post(base + "/chat", { viewerRoleId: "owner", requestId: randomUUID(), backendId: "deepseek-api",
    messages: [{ role: "user", content: "请跟进所有任务并帮我安排实施" }] });
  let state = await list();
  for (let i = 0; i < 480 && state.status === "watching" && state.summary !== "继续跟进"; i++) {
    await wait(60);
    state = await list();
  }
  assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "alpha\n");
  assert.equal(readFileSync(join(root, "other.txt"), "utf8"), "beta\n");
  assert.equal(state.status, scenario === "targeted" ? "watching" : "attention", JSON.stringify(state));
  if (scenario === "overlap") {
    assert.equal(decisions.length, 1);
    assert.equal(collab.getPlan(plan.planId).state, "awaiting_user");
    assert.equal(loop.listRounds().length, 1);
    assert.match(state.summary, /互不影响/);
    return;
  }
  assert.equal(state.pendingItems?.length, scenario === "joint" ? 2 : 1, JSON.stringify(state));
  const item = state.pendingItems!.find(entry => entry.id === verified.id)!;
  assert.equal(item.kind, "round");
  assert.equal(item.id, verified.id);
  assert.equal(item.taskId, task.id);
  const summary = (await (await fetch(server.url + "/api/workbench", { headers })).json()).workSummary;
  assert(summary.some((s: typeof item) => s.kind === item.kind && s.taskId === item.taskId &&
    s.id === item.id && s.updatedAt === item.updatedAt));
  assert.equal(collab.getPlan(plan.planId).decidedBy, "watch");
  if (scenario === "joint") {
    assert.equal(decisions.length, 6);
    assert.equal(loop.listRounds().length, 2);
    for (const entry of state.pendingItems!) {
      const match = loop.getRound(entry.id);
      assert.equal(match.state, "verified");
      assert.equal(match.taskId, entry.taskId);
    }
    assert.equal(new Set(state.pendingItems!.map(entry => entry.id)).size, 2);
    const [first, last] = state.pendingItems!;
    const adopt = async (id: string) => {
      const round = loop.getRound(id);
      await loop.applyRound(id, { requestId: randomUUID(), expectedRevision: round.revision,
        manifestHash: round.manifestHash, viewerRoleId: "owner", confirmed: true });
    };
    await adopt(first.id);
    const partial = await list();
    assert.deepEqual(partial.pendingItems, [last]);
    assert.equal(partial.status, "attention");
    assert.equal(partial.summary, "还有 1 份改动等你审查。");
    await adopt(last.id);
    const handled = await list();
    assert.equal(handled.pendingItems, undefined);
    assert.equal(handled.status, "paused");
    assert.match(handled.summary, /已处理.*继续跟进/);
    assert.equal(handled.revision, state.revision);
    assert.deepEqual(handled.events, state.events);
    assert.deepEqual(handled.usage, state.usage);
    assert.deepEqual(await list(), handled);
    assert.equal(decisions.length, 6);
    const watch = host.delegations!.watch;
    assert.equal(watch.watching, false);
    const resumed = watch.control("resume", handled.id, handled.revision, randomUUID());
    assert.equal(resumed.status, "watching");
    assert.equal(resumed.pendingItems, undefined);
    assert.equal(watch.watching, true);
    watch.control("stop", resumed.id, resumed.revision, randomUUID());
    assert.equal((await list()).status, "stopped");
    assert.equal(watch.watching, false);
    assert.equal(decisions.length, 6);
    return;
  }
  assert.equal(decisions.length, 3);
  assert(decisions.slice(1).every(batch => !batch.some(entry => entry.state === "verified")));
  for (const secret of [task.id, second.id, verified.id, plan.planId, "PRIVATE_", "input.txt", "other.txt", "pendingItems"]) {
    assert(!requests.some(req => req.includes(secret)), secret);
  }
  await wait(2300);
  assert.equal(decisions.length, 3);
  assert.equal((await list()).events.filter(e => e.text === "请采纳第一项").length, 1);
  const control = async (action: string) => {
    const current = await list();
    await post(base + "/watch/" + action, { viewerRoleId: "owner", requestId: randomUUID(),
      id: current.id, expectedRevision: current.revision });
  };
  await control("pause");
  assert.deepEqual((await list()).pendingItems, [item]);
  store.createDraftTask("另一项新增工作");
  await control("resume");
  for (let i = 0; i < 150 && decisions.length === 3; i++) await wait(50);
  assert.equal(decisions.length, 4);
  assert(decisions.at(-1)?.some(row => row.title === "另一项新增工作"));
  assert(!decisions.at(-1)?.some(row => row.state === "verified"));
  assert.deepEqual((await list()).pendingItems, [item]);
  store.createDraftTask("依赖第一项的任务", randomUUID(), [task.id]);
  assert.equal(watchBoard(loop, {}).independent.size, 0);
  for (let i = 0; i < 150 && (await list()).status === "watching"; i++) await wait(50);
  assert.equal((await list()).status, "attention");
  assert.equal(decisions.length, 4);
  await loop.applyRound(verified.id, { requestId: randomUUID(), expectedRevision: verified.revision,
    manifestHash: verified.manifestHash, viewerRoleId: "owner", confirmed: true });
  const blocked = await list();
  assert.equal(blocked.pendingItems, undefined);
  assert.equal(blocked.status, "attention");
  assert.match(blocked.summary, /互相影响/);
}

async function planFixture(t: TestContext, decision: NonNullable<Stub["decision"]>) {
  const model = mockProvider({ chat: {}, decision });
  const env = await watchPlan(t, { deepSeekApiConfig: model.config });
  const { plan, workspaceBinding, server, headers } = env;
  const grant = ({ planId, version, fingerprint }: WatchPlanRef = plan) => ({
    workspaceBinding, viewerRoleId: "owner", requestId: randomUUID(), backendId: "deepseek-api", planId, version, fingerprint,
  });
  const enroll = async (body: object, expected = 200, path = base + "/watch/plan") => {
    const response = await fetch(server.url + path, { method: "POST", headers, body: JSON.stringify(body) });
    const report = await response.json();
    assert.equal(response.status, expected, JSON.stringify(report).slice(0, 300));
    if (expected === 200) assert(report.reply && report.watch);
    return report.watch as WatchState;
  };
  const read = async (): Promise<WatchState> => (await (await fetch(server.url + base, { headers })).json()).watch;
  const until = async (condition: (w: WatchState) => boolean) => {
    for (let i = 0; i < 700; i++) {
      const state = await read();
      if (condition(state)) return state;
      await wait(100);
    }
    throw new Error("Plan watch did not settle: " + JSON.stringify(await read()));
  };
  const copy = () => ({
    requestId: randomUUID(), taskId: plan.taskId, roundId: plan.roundId, candidateId: plan.candidateId,
    title: "另一个方案", body: "PRIVATE_SIBLING", paths: plan.paths, inputs: plan.inputs, acceptance: plan.acceptance,
  });
  return { ...env, ...model, grant, enroll, read, until, copy };
}

test("plan watch enrolls only a current unrestricted review, never a sibling, and closes on owner adoption",
  { timeout: 120_000 }, async t => {
    const actions: string[] = [];
    const env = await planFixture(t, targets => {
      const target = targets[0];
      if (!target.actions.length) return { action: "wait", reason: "等待进展" };
      const operation = target.actions[0];
      actions.push(operation);
      return { action: "act", targetId: target.id, operation, reason: "继续" };
    });
    const { collab, plan, store, root, grant, enroll, loop, read, requests, decisions } = env;
    const other = await collab.createPlan(env.copy());
    store.createDraftTask(env.task.title, randomUUID());
    await enroll(grant(other), 409);
    const hidden = await collab.createPlan({ ...env.copy(), visibility: ["review"] });
    await enroll(grant(hidden), 409);
    await enroll({ ...grant(), viewerRoleId: "review" }, 403);
    await enroll(grant(), 403, base + "/watch/plan?roleId=other");
    await enroll({ ...grant(), workspaceBinding: {} }, 409);
    await enroll({ ...grant(), version: 2 }, 409);
    await enroll({ ...grant(), fingerprint: "0".repeat(64) }, 409);
    await enroll({ ...grant(), taskId: other.taskId }, 400);
    await enroll({ ...grant(), autoApply: true }, 400);
    writeFileSync(join(root, "input.txt"), "outside\n");
    await enroll(grant(), 409);
    writeFileSync(join(root, "input.txt"), "alpha\n");
    assert.equal(requests.length, 0);
    const request = grant();
    const started = await enroll(request);
    assert.equal(started.mode, "advance");
    assert.equal(started.taskId, plan.taskId);
    assert.equal(started.taskTitle, plan.title);
    assert.deepEqual(started.plan, { planId: plan.planId, version: plan.version, fingerprint: plan.fingerprint });
    assert.equal((await enroll(request)).id, started.id);
    await enroll({ ...request, planId: other.planId }, 409);
    await enroll(grant(), 409);
    const waiting = await env.until(w => w.status !== "watching");
    assert.equal(waiting.status, "attention", JSON.stringify(waiting));
    assert.match(waiting.summary, /已通过验收/);
    assert.equal(waiting.pendingItems?.length, 1);
    assert.deepEqual(actions, ["approve", "freeze", "dispatch", "submit", "verify"]);
    assert(decisions.every(batch => batch.length === 1));
    assert.equal(env.chatCalls.length, 0);
    assert.equal(collab.getPlan(other.planId).state, "draft");
    for (const text of [store.root, "PRIVATE_", plan.planId, plan.fingerprint, other.title, "input.txt"]) {
      assert(!requests.some(request => request.includes(text)), text);
    }
    const verified = loop.listRounds()[0];
    assert.equal(verified.state, "verified");
    assert.equal(waiting.pendingItems![0].id, verified.id);
    assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "alpha\n");
    const calls = requests.length;
    await loop.applyRound(verified.id, { requestId: randomUUID(), expectedRevision: verified.revision,
      manifestHash: verified.manifestHash, viewerRoleId: "owner", confirmed: true });
    const done = await read();
    assert.equal(done.status, "done");
    assert.equal(done.pendingItems, undefined);
    assert.match(done.summary, /已采纳/);
    assert.equal((await enroll(request)).status, "done");
    assert.equal(requests.length, calls);
  });

test("plan watch can begin during review, keeps its version on restart and discards an in-flight approval after replacement",
  { timeout: 90_000 }, async t => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const env = await planFixture(t, async targets => {
      await gate;
      return { action: "act", operation: "approve", targetId: targets[0].id, reason: "PRIVATE_OLD_DECISION" };
    });
    const { collab, host, plan, grant, read, post, enroll, until } = env;
    const pin = await collab.createPlan(env.copy());
    await post("/api/collaboration/plans/" + pin.planId + "/review", {
      version: pin.version, fingerprint: pin.fingerprint, maxTurns: 1, requestId: randomUUID(),
    });
    assert.equal(collab.getPlan(pin.planId).state, "review_pending");
    const started = await enroll(grant(pin));
    host.delegations!.close();
    host.delegations = undefined;
    const paused = await read();
    assert.equal(paused.status, "paused");
    assert.deepEqual(paused.plan, started.plan);
    await post(base + "/watch/resume", { viewerRoleId: "owner", id: paused.id,
      expectedRevision: paused.revision, requestId: randomUUID() });
    await until(w => w.usage.requests === 1);
    try {
      assert.equal(collab.getPlan(pin.planId).state, "awaiting_user");
      const next = await collab.createPlanVersion(pin.planId, { ...env.copy(), expectedVersion: 1 });
      assert.equal(next.version, 2);
    } finally { release(); }
    const closed = await until(w => w.status !== "watching");
    assert.equal(closed.status, "stopped", JSON.stringify(closed));
    assert.match(closed.summary, /失效/);
    assert(!JSON.stringify(closed).includes("PRIVATE_OLD_DECISION"));
    assert.equal(env.decisions.length, 1);
    assert.equal(env.decisions[0].length, 1);
    assert.equal(env.decisions[0][0].title, pin.title);
    assert.equal(collab.getPlan(pin.planId, 1).state, "awaiting_user");
    assert.equal(collab.getPlan(plan.planId).state, "awaiting_user");
    await enroll(grant(pin), 409);
  });

for (const scenario of ["targeted", "joint", "overlap"] as const) {
  test("verified work requires owner adoption and an independent scope before more actions: " + scenario,
    { timeout: 90_000 }, t => verifiedCase(t, scenario));
}

test("scoped watches never broaden on unknown title, cannot act in observe mode and never leak a hidden goal", async t => {
  const stub: Stub = { chat: { watch: true, taskTitle: "点心" },
    decision: targets => ({ action: "act", operation: "approve", targetId: targets[0].id, reason: "override" }) };
  const env = await fixture(t, stub);
  env.store().createDraftTask("保密内容");
  const goal = "请盯着点心任务，出现问题时提醒我。";
  await env.chat(goal);
  const missing = await env.until(state => state.status === "attention");
  assert.equal(env.decisions.length, 0);
  assert.match(missing.summary, /匹配/);
  env.store().createDraftTask("点心");
  await env.control(missing, "resume");
  const invalid = await env.until(state => state.status === "attention");
  assert.equal(invalid.usage.requests, 1);
  assert.equal(env.decisions[0].length, 1);
  assert.equal(env.decisions[0][0].title, "点心");
  assert.deepEqual(env.decisions[0][0].actions, []);
  assert.equal(env.store().listTasks()[0].state, "draft");
  await env.request(base + "?roleId=other", undefined, 403);
  await env.request(base + "/watch/stop", { ...env.common(), viewerRoleId: "member",
    id: invalid.id, expectedRevision: invalid.revision }, 403);
  await env.request(base + "/watch/stop", { ...env.common(), workspaceBinding: {},
    id: invalid.id, expectedRevision: invalid.revision }, 409);
  assert(!JSON.stringify(await env.request("/api/state")).includes(goal));
});

test("switching project or restarting pauses without paid replay and resumes against a new binding", async t => {
  const env = await fixture(t, { chat: { watch: true, mode: "advance" },
    decision: () => ({ action: "finish", reason: "跟进完成" }) });
  const id = randomUUID();
  const started = await env.chat("请持续帮我确认并推进项目", id);
  assert.equal(started.watch.mode, "advance");
  await env.until(state => !!state.lastCheckedAt);
  await env.open(join(env.dir, "elsewhere"));
  assert.equal(await env.latest(), undefined);
  await env.open(env.workspace);
  const paused = (await env.latest())!;
  assert.equal(paused.status, "paused");
  assert.equal(paused.id, started.watch.id);
  await env.control(paused, "resume");
  await env.restart();
  const recovered = (await env.latest())!;
  assert.equal(recovered.status, "paused");
  assert.equal((await env.chat("请持续帮我确认并推进项目", id)).watch.id, paused.id);
  assert.equal(env.chatCalls.length, 1);
  env.store().createDraftTask("新任务");
  assert.equal(env.decisions.length, 0);
  await env.control(recovered, "resume");
  const finished = await env.until(state => state.status === "done");
  assert.equal(finished.usage.requests, 1);
});

test("pause during an outstanding model call prevents stale decisions and keeps the cost reservation", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const env = await fixture(t, { chat: { watch: true },
    decision: async () => { await gate; return { action: "finish", reason: "late" }; } });
  env.store().createDraftTask("任务");
  await env.chat();
  const pending = await env.until(state => state.usage.requests === 1);
  await env.request("/api/workspace", { path: join(env.dir, "elsewhere") }, 409);
  const paused = await env.control(pending, "pause");
  release();
  await wait(100);
  assert.equal((await env.latest())?.status, "paused");
  assert(paused.usage.estimatedCostUsd > 0);
  assert.equal(paused.usage.outputTokens, 0);
  assert(!JSON.stringify(await env.latest()).includes("late"));
});

test("watch decisions respect the configured request cap", async t => {
  const env = await fixture(t, { chat: { watch: true } });
  env.config.maxRequests = 1;
  env.store().createDraftTask("first");
  await env.chat();
  await env.until(state => state.summary === "等待任务变化");
  env.store().createDraftTask("second");
  const final = await env.until(state => state.status === "stopped");
  assert.equal(final.usage.requests, 1);
  assert.equal(env.decisions.length, 1);
});

test("model backoff honors Retry-After through a pause and restart, then observes fresh tasks and fresh tokens", async t => {
  let calls = 0;
  const env = await fixture(t, { chat: { watch: true }, decision: () => {
    if (++calls === 1) return new Response("PRIVATE_HTTP", { status: 503, headers: { "Retry-After": "45" } });
    return { action: "wait", reason: "已恢复" };
  } });
  const start = Date.now();
  let offset = 0;
  t.mock.method(Date, "now", () => start + offset);
  env.store().createDraftTask("原任务");
  await env.chat();
  const failed = await env.until(w => w.events.length > 1);
  assert.equal(failed.status, "watching");
  assert.match(failed.summary, /45 秒后/);
  assert.equal(failed.usage.requests, 1);
  assert(failed.usage.estimatedCostUsd !== undefined && failed.usage.estimatedCostUsd > 0);
  assert(!JSON.stringify(failed).includes("PRIVATE_HTTP"));
  await env.control(failed, "pause");
  await env.restart();
  const paused = (await env.latest())!;
  assert.equal(paused.status, "paused");
  env.store().createDraftTask("新任务");
  offset = 44_000;
  await env.control(paused, "resume");
  await wait(350);
  assert.equal(calls, 1);
  offset = 45_000;
  const recovered = await env.until(w => w.summary === "已恢复");
  assert.equal(calls, 2);
  assert.equal(env.decisions[1].length, 2);
  assert(env.decisions[1].every(t => t.id !== env.decisions[0][0].id));
  assert.equal(recovered.usage.requests, 2);
  assert(recovered.usage.estimatedCostUsd !== undefined && recovered.usage.estimatedCostUsd > failed.usage.estimatedCostUsd);
  await wait(2300);
  assert.equal(calls, 2);
});

test("an unchanged task is reconsidered only twice on consecutive transient failures, then needs help", async t => {
  const env = await fixture(t, { chat: { watch: true }, decision: () => {
    throw Object.assign(new TypeError("PRIVATE_FETCH"), { cause: { code: "ETIMEDOUT" } });
  } });
  const start = Date.now();
  let offset = 0;
  t.mock.method(Date, "now", () => start + offset);
  env.store().createDraftTask("任务");
  await env.chat();
  const failed = await env.until(w => w.events.length > 1);
  assert.match(failed.summary, /10 秒后/);
  assert.equal(failed.status, "watching");
  offset = 10_000;
  const second = await env.until(w => w.events.length > 2);
  assert.match(second.summary, /1 分钟后|60 秒后/);
  assert.equal(second.status, "watching");
  offset = 70_000;
  const final = await env.until(w => w.status === "attention");
  assert.equal(final.usage.requests, 3);
  assert(failed.usage.estimatedCostUsd !== undefined);
  assert.equal(final.usage.estimatedCostUsd, 3 * failed.usage.estimatedCostUsd);
  assert.match(final.summary, /超时/);
  assert(!JSON.stringify(final).includes("PRIVATE_FETCH"));
  await wait(2300);
  assert.equal(env.decisions.length, 3);
});

test("a rate-limited watch stops when its reserved request uses the last allowance", async t => {
  const env = await fixture(t, { chat: { watch: true }, decision: () => new Response(null, { status: 429 }) });
  env.config.maxRequests = 1;
  env.store().createDraftTask("任务");
  await env.chat();
  const final = await env.until(w => w.events.length > 1);
  assert.equal(final.status, "stopped");
  assert.equal(final.usage.requests, 1);
  assert.match(final.summary, /额度|次数/);
});

test("a retry that would outlive the authorization stops without further calls", async t => {
  const env = await fixture(t, { chat: { watch: true },
    decision: () => new Response(null, { status: 429, headers: { "Retry-After": "86400" } }) });
  env.store().createDraftTask("任务");
  await env.chat();
  const final = await env.until(w => w.events.length > 1);
  assert.equal(final.status, "stopped");
  assert.match(final.summary, /时限/);
  assert.equal(final.usage.requests, 1);
});

test("a scoped decision invalidated by another task gets reconsidered, but a lost write response is never replayed",
  { timeout: 60_000 }, async t => {
    const { decisions, config } = mockProvider({
      chat: { watch: true, mode: "advance", taskTitle: "日期分组" },
      decision: targets => {
        if (decisions.length === 1) store.createDraftTask("新任务");
        return { action: "act", targetId: targets[0].id, operation: "approve", reason: "确认" };
      },
    });
    const { store, loop, plan, server, headers, post } = await watchPlan(t, { deepSeekApiConfig: config });
    const approve = loop.collabStore.decidePlan.bind(loop.collabStore);
    let writes = 0;
    loop.collabStore.decidePlan = (...args) => {
      writes++;
      approve(...args);
      throw new ModelRequestFailure("timeout", 0);
    };
    await post(base + "/chat", { viewerRoleId: "owner", requestId: randomUUID(), backendId: "deepseek-api",
      messages: [{ role: "user", content: "请帮我跟进日期分组并安排实施" }] });
    const read = async (): Promise<WatchState> => (await (await fetch(server.url + base, { headers })).json()).watch;
    let state = await read();
    for (let i = 0; i < 150 && state.status === "watching"; i++) {
      await wait(50);
      state = await read();
    }
    assert.equal(state.status, "attention", JSON.stringify(state));
    assert.match(state.summary, /不会重复执行/);
    assert.equal(decisions.length, 2);
    assert(decisions.every(batch => batch.length === 1));
    assert.notEqual(decisions[0][0].id, decisions[1][0].id);
    assert.equal(writes, 1);
    assert.equal(loop.collabStore.getPlan(plan.planId).decidedBy, "watch");
    await wait(2300);
    assert.equal((await read()).status, "attention");
    assert.equal(decisions.length, 2);
    assert.equal(writes, 1);
  });

test("401, provider quota, malformed output and refusal stay blocked without returning private bodies", async t => {
  const responses = [
    new Response("PRIVATE_AUTH", { status: 401 }),
    Response.json({ error: { code: "insufficient_quota", message: "PRIVATE_QUOTA" } }, { status: 429 }),
    new Response("PRIVATE_BODY"),
    Response.json({ choices: [{ finish_reason: "stop", message: { refusal: "PRIVATE_REFUSAL" } }] }),
  ];
  const env = await fixture(t, { chat: { watch: true }, decision: () => responses.shift()! });
  env.store().createDraftTask("任务");
  let current = (await env.chat()).watch;
  for (const reason of [/密钥|权限/, /额度/, /回复|判断/, /回复|判断/]) {
    if (current.status === "attention") await env.control(current, "resume");
    current = await env.until(w => w.usage.requests === 4 - responses.length && w.events.length > 1 &&
      (w.status !== "watching" || w.summary.includes("重试")));
    assert.equal(current.status, "attention");
    assert.match(current.summary, reason);
    assert(!JSON.stringify(current).includes("PRIVATE_"));
  }
});

test("opening and closing a second server does not pause or duplicate the active watch on the first", async t => {
  const env = await fixture(t, { chat: { watch: true } });
  await env.chat();
  const watching = await env.until(state => !!state.lastCheckedAt);
  const second = WorkspaceStore.open(env.workspace);
  const token = randomUUID();
  const other = await startServer({ store: second, autoDiscoverEnabled: false, deepSeekApiConfig: env.config }, { token });
  try {
    const view = await fetch(other.url + base, { headers: { "x-pa-token": token } });
    assert.equal((await view.json()).watch.id, watching.id);
  } finally {
    await other.close();
    second.close();
  }
  assert.equal((await env.latest())?.status, "watching");
  await env.control(watching, "pause");
  assert.equal((await env.latest())?.status, "paused");
  assert.equal(env.decisions.length, 0);
});

test("only a matching project may start a watch, and follow-up chats get a short same-model status without the goal", async t => {
  const stub: Stub = { chat: { watch: true, projectName: "别的项目" } };
  const env = await fixture(t, stub);
  assert.match((await env.chat("帮我盯着别的项目")).reply, /目标项目/);
  assert.equal(await env.latest(), undefined);
  stub.chat = { projectName: "别的项目", goal: "改文件", paths: ["note.txt"] };
  assert.equal((await env.chat("帮我修改别的项目里的 note.txt")).goal, undefined);
  env.store().createDraftTask("提案");
  stub.chat = { watch: true, projectName: "project" };
  const started = await env.chat("帮我盯着 project 的进展 PRIVATE_GOAL_12");
  const waiting = await env.until(state => state.summary === "等待任务变化");
  assert.equal(started.watch.id, waiting.id);
  stub.chat = {};
  const answer = await env.chat("到哪了");
  assert.equal(answer.watch, undefined);
  const prompt = env.prompts.at(-1)!;
  assert.match(prompt, /等待任务变化/);
  assert.doesNotMatch(prompt, /PRIVATE_GOAL_12|提案/);
  assert(!prompt.includes(waiting.id));
  env.config.baseUrl = "http://localhost:44444";
  await env.chat("还有多久");
  assert.doesNotMatch(env.prompts.at(-1)!, /等待任务变化/);
});

test("a changed task invalidates a pending decision and a long-running task gets one local reminder", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const env = await fixture(t, { chat: { watch: true }, decision: async () => {
    if (first) {
      first = false;
      await gate;
      return { action: "finish", reason: "作废决定" };
    }
    return { action: "wait", reason: "继续等待" };
  } });
  const task = env.store().createDraftTask("部署任务");
  await env.chat();
  await env.until(state => state.usage.requests === 1);
  env.store().db.prepare("UPDATE tasks SET state='running' WHERE id=?").run(task.id);
  release();
  const waiting = await env.until(state => state.summary === "继续等待");
  assert.equal(waiting.usage.requests, 2);
  assert(!JSON.stringify(waiting).includes("作废决定"));
  const baseTime = Date.now();
  let offset = 16 * 60_000;
  t.mock.method(Date, "now", () => baseTime + offset);
  const reminded = await env.until(state => state.summary.includes("15 分钟"));
  assert.equal(reminded.status, "watching");
  offset = 32 * 60_000;
  await wait(2300);
  assert.equal((await env.latest())?.events.length, reminded.events.length);
  assert.equal(env.decisions.length, 2);
  offset = 25 * 3600_000;
  assert.equal((await env.latest())?.status, "stopped");
});
