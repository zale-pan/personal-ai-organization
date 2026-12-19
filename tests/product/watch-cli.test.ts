import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WatchState, WatchTarget } from "../../packages/contracts/watch.ts";
import { selectWatchModel, type CodexWatchConnection } from "../../packages/execution/codex-backend.ts";
import { validateModelListResponse } from "../../packages/execution/codex-protocol.ts";
import { decideWatch } from "../../packages/execution/watch-model.ts";
import { createTempTestDir } from "./test-root.ts";
import { watchPlan } from "./fixtures/watch-plan.ts";

const base = "/api/delegations";
const cli = { backendId: "codex-cli", model: "account-default" } as const;
const goal = "请持续跟进这个项目";
const entry = (content: string) => [{ role: "user", content }];
const result = (value: object) => ({ text: JSON.stringify(value), inputTokens: 11, outputTokens: 4 });

test("only a visible compatible model reported by the signed-in ChatGPT account can run a watch", () => {
  const models = validateModelListResponse({ data: [
    { id: "first" }, { id: "hidden", hidden: true, isDefault: true },
    { id: "unavailable", efforts: ["high"], isDefault: true },
    { id: "--option", isDefault: true }, { id: "valid", isDefault: true, efforts: ["low"] },
  ] });
  assert.equal(selectWatchModel("chatgpt", models), "valid");
  assert.equal(selectWatchModel("chatgpt", models.slice(0, -1)), "first");
  assert.equal(selectWatchModel("chatgpt", models.slice(1, -1)), undefined);
  for (const type of [null, "apiKey", "other"]) assert.equal(selectWatchModel(type, models), undefined);
});

type Data = { messages?: { content: string }[]; targets?: WatchTarget[]; watch?: object };
type Answer = (data: Data, signal: AbortSignal) => Promise<object> | object;

async function fixture(t: TestContext, answer: Answer) {
  const dir = createTempTestDir("cli-watch-");
  const workspace = join(dir, "empty");
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const apiKey = randomUUID();
  let apiCalls = 0;
  const token = randomUUID();
  const calls: Data[] = [];
  const identity = "PRIVATE_PROGRAM_" + randomUUID();
  const selected: CodexWatchConnection = {
    identity, model: cli.model,
    async run(input) {
      assert.deepEqual(Object.keys(input).sort(), ["data", "instruction", "signal"]);
      assert(!JSON.stringify(input).includes(apiKey));
      const data = input.data as Data;
      calls.push(data);
      return result(await answer(data, input.signal));
    },
  };
  let host: WorkspaceHost;
  let server: Awaited<ReturnType<typeof startServer>>;
  let workspaceBinding: object;
  const request = async (path: string, body?: object, status = 200) => {
    const response = await fetch(server.url + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { origin: server.url, "x-pa-token": token, "content-type": "application/json" },
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data).slice(0, 200));
    for (const secret of [apiKey, identity, "PRIVATE_FAILURE"]) assert(!JSON.stringify(data).includes(secret));
    return data;
  };
  const launch = async () => {
    host = {
      store: null, autoDiscoverEnabled: false, openAiApiConfig: { env: {} },
      deepSeekApiConfig: { env: {}, apiKey, fetchImpl: async () => {
        apiCalls++;
        return Response.json({ model: "deepseek-flash", choices: [{ index: 0, finish_reason: "stop",
          message: { role: "assistant", content: JSON.stringify({ reply: "API 答复", watch: true }) } }],
          usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } });
      } },
      codexConfig: {
        executable: process.execPath, versionArgs: [fixture, "--version", "watch-approved"],
        appServerArgs: [fixture, "watch-approved", join(dir, "rpc.jsonl")],
      },
    };
    server = await startServer(host, { token });
    workspaceBinding = (await request("/api/workspace", { path: workspace }, 201)).workspaceBinding;
  };
  const close = async () => { await server.close(); host.store?.close(); };
  t.after(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  await launch();
  const common = () => ({ workspaceBinding, requestId: randomUUID(), viewerRoleId: "owner" });
  const chat = (overrides: object = {}, status = 200) => request(base + "/chat", {
    ...common(), ...cli, messages: entry(goal), ...overrides,
  }, status);
  const latest = async (): Promise<WatchState> => (await request(base)).watch;
  const until = async (f: (value: WatchState) => boolean) => {
    for (let i = 0; i < 220; i++) {
      const state = await latest();
      if (f(state)) return state;
      await wait(25);
    }
    throw new Error("Timed out: " + JSON.stringify(await latest()));
  };
  const control = async (state: WatchState, action: string, status = 200): Promise<WatchState> =>
    request(base + "/watch/" + action, { ...common(), id: state.id, expectedRevision: state.revision }, status);
  const connect = () => {
    assert(host.codex);
    t.mock.method(host.codex, "getWatchConnection", () => ({ ...selected }));
  };
  return { host: () => host, apiKey, apiCalls: () => apiCalls, selected, calls, request, common, chat, latest, until, control,
    connect, restart: async () => { await close(); await launch(); } };
}

test("an empty project requires an explicit owner and probed model, never a test wrapper, key or file grant", async t => {
  const e = await fixture(t, () => ({ reply: "改动", goal: "修改文件", paths: ["input.txt"] }));
  assert(!(await e.request(base)).providers.some((p: { backendId: string }) => p.backendId === cli.backendId));
  const probe = await e.request("/api/backends/probe", { backend: "codex-app-server" });
  assert.equal(probe.results["codex-app-server"].status, "ready");
  assert.equal(e.host().codex!.getWatchConnection(), null, "member fixtures are not native assistants");
  await e.chat({}, 409);
  e.connect();
  const { providers } = await e.request(base);
  assert.deepEqual(providers.at(-1), { ...cli, available: true });
  assert.equal(providers.find((p: { available: boolean }) => p.available).backendId, "deepseek-api");
  await e.chat({ viewerRoleId: "review" }, 403);
  await e.chat({ workspaceBinding: {} }, 409);
  await e.chat({ model: undefined }, 400);
  await e.chat({ model: "earlier-model" }, 409);
  await e.chat({ apiKey: "untrusted" }, 400);
  await e.chat({ messages: entry("误贴 " + e.apiKey) }, 409);
  await e.chat({ executable: "untrusted" }, 400);
  await e.chat({ backendId: "deepseek-api" }, 400);
  await e.request(base, { ...e.common(), backendId: cli.backendId, confirmed: true, conversationId: "x",
    goal: "改动文件", paths: ["input.txt"], maxMinutes: 10, maxSteps: 1 }, 400);
  assert.equal(e.calls.length, 0);
  const requestId = randomUUID();
  await e.chat({ requestId, messages: entry("修改 input.txt") }, 409);
  await e.chat({ requestId, messages: entry("修改 input.txt") }, 409);
  await e.restart();
  e.connect();
  await e.chat({ requestId, messages: entry("修改 input.txt") }, 409);
  const receipts = e.host().store!.db.prepare("SELECT * FROM requests WHERE key GLOB '__pa_internal__:assistant-cli:v1:*'").all();
  assert(!JSON.stringify(receipts).includes("input.txt"));
  assert(!JSON.stringify(receipts).includes(requestId));
  assert(!JSON.stringify(receipts).includes(e.apiKey));
  assert.equal(e.calls.length, 1);
  assert.equal(e.apiCalls(), 0);
  assert.equal(await e.latest(), undefined);
});

test("one-shot CLI lookup never replaces an API watch or reads its progress", async t => {
  const e = await fixture(t, () => ({ reply: "查看进度", lookup: "progress" }));
  const original = await e.chat({ backendId: "deepseek-api", model: undefined });
  e.connect();
  assert.equal((await e.chat({ messages: entry("现在到哪一步了") })).lookup, "progress");
  assert.equal(e.calls[0].watch, undefined);
  const current = await e.latest();
  assert.equal(current.id, original.watch.id);
  assert.equal(current.backendId, "deepseek-api");
  assert.equal(current.usage.estimatedCostUsd, 0);
  assert.equal(e.apiCalls(), 1);
});

test("CLI reservations survive pause and restart, binding the program, model and original 24h deadline", async t => {
  const e = await fixture(t, data => data.targets ? { action: "wait", reason: "观察任务" } :
    { reply: "跟进", watch: true });
  e.connect();
  e.host().store!.createDraftTask("未完成任务");
  const requestId = randomUUID();
  const { watch } = await e.chat({ requestId });
  assert.deepEqual(watch.usage, { requests: 1, inputTokens: 11, outputTokens: 4 });
  assert.equal(watch.model, cli.model);
  assert.equal((await e.chat({ requestId })).watch.id, watch.id);
  await e.chat({ requestId, model: "other" }, 409);
  const current = await e.until(w => w.summary === "观察任务");
  assert.deepEqual(current.usage, { requests: 2, inputTokens: 22, outputTokens: 8 });
  e.host().delegations!.credentialChanged("deepseek-api");
  await e.control(current, "pause");
  await e.restart();
  const paused = await e.latest();
  assert.equal(paused.status, "paused");
  assert.equal((await e.chat({ requestId })).watch.id, watch.id);
  await e.control(paused, "resume", 409);
  e.connect();
  e.selected.model = "other";
  await e.control(paused, "resume", 409);
  e.selected.model = cli.model;
  const identity = e.selected.identity;
  e.selected.identity = "other";
  await e.control(paused, "resume", 409);
  e.selected.identity = identity;
  const resumed = await e.control(paused, "resume");
  assert.deepEqual(resumed.usage, current.usage);
  assert.equal(resumed.expiresAt, watch.expiresAt);
  assert.equal(Date.parse(watch.expiresAt) - Date.parse(watch.createdAt), 24 * 60 * 60_000);
  t.mock.method(Date, "now", () => Date.parse(watch.expiresAt) + 1);
  assert.equal((await e.latest()).status, "stopped");
  assert.equal(e.calls.length, 2);
  assert.equal(e.apiCalls(), 0);
});

test("failed CLI turns stay charged once and never retry or expose private diagnostics", async t => {
  const e = await fixture(t, data => {
    if (!data.targets) return { reply: "观察", watch: true };
    throw new Error("PRIVATE_FAILURE 503");
  });
  e.connect();
  e.host().store!.createDraftTask("任务");
  await e.chat();
  const blocked = await e.until(w => w.status === "attention");
  assert.match(blocked.summary, /本机 Codex/);
  assert.deepEqual(blocked.usage, { requests: 2, inputTokens: 11, outputTokens: 4 });
  assert.equal(e.calls.length, 2);
  assert.equal(e.apiCalls(), 0);
});

test("the 24th CLI call can finish, an extra call never starts, and cancellation wins over late output", async () => {
  let calls = 0;
  const usage = { requests: 23, inputTokens: 0, outputTokens: 0 };
  const abort = new AbortController();
  const ctx = {
    ...cli, usage, maxRequests: 99, signal: abort.signal, requestId: randomUUID(), saveUsage: () => {},
    run: async () => {
      calls++;
      assert.equal(usage.requests, 24);
      return result({ action: "finish", reason: "结束" });
    },
  };
  const data = { goal, targets: [], history: [] };
  assert.equal((await decideWatch(ctx, data)).action, "finish");
  await assert.rejects(decideWatch(ctx, data), /请求次数/);
  assert.deepEqual(usage, { requests: 24, inputTokens: 11, outputTokens: 4 });
  assert.equal(calls, 1);
  usage.requests = 23;
  await assert.rejects(decideWatch({ ...ctx, run: async () => {
    abort.abort();
    return result({ action: "finish", reason: "迟到的答复" });
  } }, data), /取消/);
  assert.deepEqual(usage, { requests: 24, inputTokens: 11, outputTokens: 4 });
});

test("a paused CLI decision retains one reservation and cannot write a late result", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let pending: AbortSignal | undefined;
  const e = await fixture(t, async (data, signal) => {
    if (!data.targets) return { reply: "跟进", watch: true };
    pending = signal;
    await gate;
    return { action: "finish", reason: "迟到的答复" };
  });
  e.connect();
  e.host().store!.createDraftTask("新任务");
  await e.chat();
  const inFlight = await e.until(w => w.usage.requests === 2);
  await e.control(inFlight, "pause");
  release();
  await wait(50);
  const paused = await e.latest();
  assert(pending?.aborted);
  assert.equal(paused.status, "paused");
  assert.deepEqual(paused.usage, { requests: 2, inputTokens: 11, outputTokens: 4 });
  assert(!JSON.stringify(paused).includes("迟到的答复"));
});

test("a plan grant uses only its exact CLI model, and a changed model invalidates an in-flight approval", async t => {
  const e = await watchPlan(t);
  const { planId, version, fingerprint } = e.plan;
  const grant = { workspaceBinding: e.workspaceBinding, viewerRoleId: "owner", requestId: randomUUID(),
    ...cli, planId, version, fingerprint };
  const enroll = async (overrides: object, status: number) => {
    const response = await fetch(e.server.url + base + "/watch/plan", {
      method: "POST", headers: e.headers, body: JSON.stringify({ ...grant, ...overrides }),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data).slice(0, 150));
    return data.watch;
  };
  let model: string = cli.model;
  let calls = 0;
  const run: CodexWatchConnection["run"] = async ({ data }) => {
    calls++;
    const [target] = (data as Data).targets!;
    assert(target.actions.includes("approve"));
    model = "changed";
    return result({ action: "act", targetId: target.id, operation: "approve", reason: "通过" });
  };
  t.mock.method(e.host.codex!, "getWatchConnection", () => ({ model, identity: "original", run }));
  await enroll({ model: undefined }, 400);
  await enroll({ model: "stale" }, 409);
  const watch = await enroll({}, 200);
  assert.deepEqual(watch.plan, { planId, version, fingerprint });
  assert.deepEqual(watch.usage, { requests: 0, inputTokens: 0, outputTokens: 0 });
  const current = () => e.host.delegations!.watch.snapshot()!;
  for (let i = 0; i < 100 && current().status === "watching"; i++) await wait(25);
  assert.equal(current().status, "attention");
  assert.equal(current().usage.requests, 1);
  assert.equal(e.collab.getPlan(planId).state, "awaiting_user");
  assert.equal(calls, 1);
});

test("the last authorized CLI decision can approve a plan, then stops before launching any further action", async t => {
  const e = await watchPlan(t);
  const { planId, version, fingerprint } = e.plan;
  const common = () => ({ workspaceBinding: e.workspaceBinding, viewerRoleId: "owner", requestId: randomUUID() });
  let calls = 0;
  const run: CodexWatchConnection["run"] = async ({ data }) => {
    const [target] = (data as Data).targets!;
    calls++;
    assert.equal(e.host.delegations!.watch.snapshot()!.usage.requests, calls);
    assert(target.actions.includes("approve"));
    return result(calls === 24
      ? { action: "act", targetId: target.id, operation: "approve", reason: "批准" }
      : { action: "ask", reason: "需要核对" });
  };
  t.mock.method(e.host.codex!, "getWatchConnection", () => ({ model: cli.model, identity: "original", run }));
  await e.post(base + "/watch/plan", { ...common(), ...cli, planId, version, fingerprint });
  const current = () => e.host.delegations!.watch.snapshot()!;
  for (let i = 1; i <= 24; i++) {
    for (let j = 0; j < 150 && current().status === "watching"; j++) await wait(20);
    const state = current();
    assert.equal(state.status, i === 24 ? "stopped" : "attention");
    assert.deepEqual(state.usage, { requests: i, inputTokens: i * 11, outputTokens: i * 4 });
    if (i < 24) await e.post(base + "/watch/resume", { ...common(), id: state.id, expectedRevision: state.revision });
  }
  assert.equal(calls, 24);
  assert.equal(e.collab.getPlan(planId).state, "approved");
  assert.match(current().summary, /24 次本机 Codex/);
});
