import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import type { WatchState, WatchTarget } from "../../packages/contracts/watch.ts";
import { createTempTestDir } from "./test-root.ts";

type Stub = {
  chat: Record<string, unknown>;
  decision?(targets: WatchTarget[]): Promise<object> | object;
};
const base = "/api/delegations";
const original = "请持续跟进这个项目，观察并提醒我。";
async function fixture(t: TestContext, stub: Stub) {
  const dir = createTempTestDir("watch-http-");
  const workspace = join(dir, "project");
  const key = "mock-" + randomUUID();
  const token = randomUUID();
  const decisions: WatchTarget[][] = [];
  const chatCalls: string[] = [];
  const prompts: string[] = [];
  const config = {
    env: {}, apiKey: key, baseUrl: "http://127.0.0.1:49001", maxRequests: 24,
    fetchImpl: (async (_, init) => {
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
      return Response.json({
        id: "mock", model: req.model, choices: [{ index: 0,
          message: { role: "assistant", content: JSON.stringify(value) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 111, completion_tokens: 35, total_tokens: 146 },
      });
    }) as typeof fetch,
  };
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
  assert.equal((await env.chat("请继续观察")).watch.id, waiting.id);
  assert.equal((await env.latest())?.goal, original);
  await env.control(waiting, "stop", 409);
  const request = randomUUID();
  assert.equal((await env.control(attention, "stop", 200, request)).status, "stopped");
  assert.equal((await env.control(attention, "stop", 200, request)).status, "stopped");
  await env.control(attention, "resume", 409);
});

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
