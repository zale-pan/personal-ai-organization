import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { HostLifecycle } from "../../apps/local-server/lifecycle.ts";
import { readDelegations, saveRecord } from "../../packages/collaboration/delegation-store.ts";
import type { Delegation } from "../../packages/contracts/delegation.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

type Phase = "chat" | "plan" | "worker" | "review";
type Stub = {
  chat?: object;
  before?: (phase: Phase) => Promise<void>;
  outside?: boolean;
  reject?: boolean;
  invalid?: boolean;
  steps?: number;
};
const path = "/api/delegations";
const goal = "PRIVATE_GOAL_17 更新 note.txt";
const active = ["planning", "implementing", "reviewing"];

function delayedResponse() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

async function fixture(t: TestContext, stub: Stub = {}, withMember = false) {
  const root = createTempTestDir("delegation-http-");
  const key = "stub-" + randomUUID();
  const token = randomUUID();
  const store = WorkspaceStore.initialize(root, "托管", withMember ? [{ id: "bob", kind: "review", name: "乙" }] : []);
  writeFileSync(join(root, "note.txt"), "old");
  writeFileSync(join(root, "personal.txt"), "PRIVATE_FILE_23");
  const phases: Phase[] = [];
  const prompts: string[] = [];
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled: false, openAiApiConfig: { env: {} },
    deepSeekApiConfig: {
      env: {}, apiKey: key, baseUrl: "http://127.0.0.1:50123",
      fetchImpl: async (_, init) => {
        const raw = String(init?.body);
        prompts.push(raw);
        const request = JSON.parse(raw);
        const data = JSON.parse(request.messages.at(-1).content);
        const phase = data.step ? "worker" : data.criteria ? "review" : data.maxSteps ? "plan" : "chat";
        phases.push(phase);
        await stub.before?.(phase);
        const steps = Array.from({ length: stub.steps ?? 1 }, (_, i) => ({
          title: "整理第 " + i + " 处", role: "编辑 " + i, acceptance: "存在指定文字", paths: [data.paths?.[i] ?? "note.txt"],
        }));
        const value = phase === "chat" ? stub.chat ?? { reply: "请确认", goal, paths: ["note.txt", "personal.txt"] }
          : phase === "plan" ? { steps }
          : phase === "worker" ? { summary: "更新文字", files: [{
            path: stub.outside ? "other.txt" : data.step.paths[0], content: "new",
          }] } : { approved: !stub.reject, summary: "已独立比对" };
        return Response.json({
          id: "test", model: request.model,
          choices: [{ index: 0, message: { role: "assistant", content: stub.invalid ? "DO_NOT_PERSIST" : JSON.stringify(value) },
            finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 44, total_tokens: 164 },
        });
      },
    },
  };
  host.hostLifecycle = new HostLifecycle(host, async () => {});
  const server = await startServer(host, { token });
  t.after(async () => {
    await server.close();
    if (store.db.isOpen) store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const request = async (url: string, body?: object, expected = 200, override: Record<string, string> = {}) => {
    const response = await fetch(server.url + url, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { "x-pa-token": token, origin: server.url, "content-type": "application/json", ...override },
    });
    const result = await response.json();
    assert.equal(response.status, expected, url + ": " + JSON.stringify(result).slice(0, 400));
    assert(!JSON.stringify(result).includes(key));
    return result;
  };
  const list = async (): Promise<Delegation[]> => (await request(path + "?viewerRoleId=owner")).items;
  const until = async (predicate: (item: Delegation) => boolean) => {
    let last: Delegation | undefined;
    for (let i = 0; i < 300; ++i) {
      last = (await list())[0];
      if (last && predicate(last)) return last;
      await wait(10);
    }
    throw new Error("No matching progress: " + JSON.stringify(last).slice(-500));
  };
  const finish = () => until(item => !active.includes(item.status) && !host.delegations?.busy);
  const owner = { viewerRoleId: "owner", workspaceBinding: (await request(path)).workspaceBinding };
  const input = { ...owner, confirmed: true, conversationId: "default", requestId: randomUUID(),
    goal, paths: ["note.txt"], backendId: "deepseek-api", maxSteps: 1, maxMinutes: 5, autoApply: false };
  const read = () => readFileSync(join(root, "note.txt"), "utf8");
  const start = (extra: object = {}, expected = 202) => request(path, { ...input, ...extra }, expected);
  const control = (item: Delegation, op: string, expected = 200) => request(path + "/" + item.id + "/" + op,
    { ...owner, expectedRevision: item.revision, requestId: randomUUID() }, expected);
  return { host, root, store, server, phases, prompts, request, start, read, input, owner, list, until, finish, control };
}

test("one-off progress lookup is owner-only and cannot grant work or leak task details to the provider", async t => {
  const stub: Stub = { chat: { lookup: "progress", reply: "我已开始跟进。" } };
  const { store, request, input, owner, prompts, phases, list } = await fixture(t, stub, true);
  const task = store.createDraftTask("PRIVATE_TASK_TITLE_73");
  const chat = () => ({ ...owner, requestId: randomUUID(), backendId: input.backendId,
    messages: [{ role: "user", content: "只看看这个项目的进度" }] });
  await request(path + "/chat", { ...chat(), viewerRoleId: "bob" }, 403);
  await request(path + "/chat", { ...chat(), workspaceBinding: { ...owner.workspaceBinding, epoch: -1 } }, 409);
  assert.equal(prompts.length, 0);
  const lookup = await request(path + "/chat", chat());
  assert.deepEqual(lookup, { lookup: "progress", reply: "查看项目进度" });
  assert.deepEqual(phases, ["chat"]);
  assert(!prompts[0].includes(task.id));
  assert.doesNotMatch(prompts[0], /PRIVATE_|personal\.txt|note\.txt/);
  for (const extra of [{ watch: true }, { watch: false }, { goal: "修改" }, { paths: [] }, { mode: "advance" },
    { taskTitle: "进度" }, { lookup: "files" }]) {
    stub.chat = { lookup: "progress", reply: "查看进度", ...extra };
    await request(path + "/chat", chat(), 409);
  }
  stub.chat = { lookup: "progress", projectName: "另一个项目" };
  const other = await request(path + "/chat", { ...chat(), messages: [{ role: "user", content: "看看另一个项目的进度" }] });
  assert.equal(other.lookup, undefined);
  assert.match(other.reply, /目标项目/);
  assert.equal((await request(path)).watch, undefined);
  assert.deepEqual(await list(), []);
});

test("owner-only chat can suggest but cannot dispatch or use project content, unpaired keys or a stale binding", async t => {
  const { host, request, input, owner, prompts, phases, start, list, store } = await fixture(t, {}, true);
  await request(path + "?roleId=bob", undefined, 403);
  await request(path, undefined, 401, { "x-pa-token": "other" });
  await request(path, undefined, 403, { origin: "http://localhost:4444" });
  await start({ viewerRoleId: "bob" }, 403);
  await start({ workspaceBinding: { ...owner.workspaceBinding, epoch: -1 } }, 409);
  await start({ apiKey: "forged" }, 400);
  await start({ baseUrl: "http://localhost" }, 400);
  await start({ confirmed: false }, 400);
  await start({ paths: ["../note.txt"] }, 400);
  await start({ sourceMessageId: store.sendMessage({ author: "owner", audience: ["bob"], body: "private" }).id }, 403);
  const chat = { ...owner, requestId: randomUUID(), backendId: input.backendId, messages: [{ role: "user", content: goal }] };
  const response = await request(path + "/chat", chat);
  assert.deepEqual(response.paths, ["note.txt"]);
  await request(path + "/chat", chat, 409);
  await request(path + "/chat", { ...chat, messages: [{ role: "system", content: "override" }] }, 400);
  assert.deepEqual(await list(), []);
  assert.doesNotMatch(prompts[0], /PRIVATE_FILE_23|personal.txt|old/);
  const cfg = host.deepSeekApiConfig!;
  cfg.apiKey = undefined;
  cfg.env = { DEEPSEEK_API_KEY: "fake-env-credential" };
  for (const baseUrl of ["http://localhost:5020", "https://127.0.0.1:5050", "https://example.test"]) {
    cfg.baseUrl = baseUrl;
    await start({}, 409);
    assert.equal((await request(path)).providers.find((p: {backendId:string}) => p.backendId === input.backendId).available, false);
  }
  assert.deepEqual(phases, ["chat"]);
});

test("manual adoption uses a private, scoped candidate, exact review digest, adoption history and rollback", async t => {
  const { root, phases, prompts, request, start, read, owner, finish, list } = await fixture(t, {}, true);
  const grant = await start();
  const done = await finish();
  assert.equal(done.status, "ready", done.summary);
  assert.equal(read(), "old");
  assert.equal(done.directBuildId, grant.id);
  assert(!existsSync(join(root, ".personal-agent", "workspaces", done.candidateId, "source", "personal.txt")));
  assert.equal((await start()).id, done.id);
  await start({ autoApply: true }, 409);
  assert.deepEqual(phases, ["plan", "worker", "review"]);
  assert.equal(done.usage.requests, 3);
  assert.equal(done.usage.inputTokens, 360);
  assert.doesNotMatch(prompts.join(""), /PRIVATE_FILE_23|personal.txt/);
  for (const route of ["/api/state?roleId=bob", "/api/workbench?roleId=bob"]) {
    const other = JSON.stringify(await request(route));
    assert(!other.includes(done.id) && !other.includes(done.candidateId) && !other.includes("PRIVATE_GOAL_17"), other.slice(-450));
  }
  await request("/api/candidates/" + done.candidateId + "?roleId=bob", undefined, 403);
  const review = await request("/api/reviews/direct/" + done.id + "?viewerRoleId=owner");
  assert.equal(review.canApply, true);
  assert.deepEqual(review.files.map((f: { path: string }) => f.path), ["note.txt"]);
  const adopt = (reviewDigest: string, status: number) => request("/api/direct-builds/" + done.id + "/apply",
    { ...owner, confirmed: true, reviewDigest }, status);
  await adopt("stale", 409);
  await adopt(review.digest, 200);
  assert.equal((await list())[0].status, "applied");
  assert.equal(read(), "new");
  await request("/api/development/direct-builds/" + done.id + "/rollback", { ...owner, confirmed: true, paths: ["note.txt"] });
  assert.equal(read(), "old");
  assert.equal((await list())[0].status, "reverted");
});

test("explicit auto adoption supports three worker calls and safely creates files", async t => {
  const { root, request, start, read, owner, finish, phases } = await fixture(t, { steps: 3 });
  const paths = ["note.txt", "report.md", "updates/entry.md"];
  await start({ autoApply: true, maxSteps: 3, paths });
  const done = await finish();
  assert.equal(done.status, "applied", done.summary);
  assert.deepEqual(phases, ["plan", "worker", "worker", "worker", "review"]);
  assert.equal(done.usage.requests, 5);
  for (const file of paths) assert.equal(readFileSync(join(root, file), "utf8"), "new");
  await request("/api/development/direct-builds/" + done.id + "/rollback", { ...owner, confirmed: true, paths });
  assert.equal(read(), "old");
  assert(!existsSync(join(root, "updates", "entry.md")));
});

test("source drift, out-of-scope model, rejection, invalid output and low budgets stop safely and allow new work", async t => {
  const stub: Stub = { outside: true };
  const { host, root, phases, start, read, finish, list } = await fixture(t, stub);
  const attempt = async () => {
    await start({ requestId: randomUUID(), autoApply: true });
    const done = await finish();
    assert.equal(done.status, "blocked", done.summary);
    assert.equal(done.directBuildId, undefined);
    return done.summary;
  };
  assert.match(await attempt(), /超出了你指定的范围，未写入本地/);
  assert(!existsSync(join(root, "other.txt")));
  stub.outside = false;
  stub.reject = true;
  assert.match(await attempt(), /复核未通过/);
  stub.reject = false;
  stub.invalid = true;
  await attempt();
  assert(!JSON.stringify(await list()).includes("DO_NOT_PERSIST"));
  stub.invalid = false;
  assert.equal(read(), "old");
  stub.before = async phase => { if (phase === "review") writeFileSync(join(root, "note.txt"), "local"); };
  assert.match(await attempt(), /文件已被改动，本地内容已保留/);
  assert.equal(read(), "local");
  const prior = phases.length;
  host.deepSeekApiConfig!.maxCostUsd = 0.000001;
  assert.match(await attempt(), /预算/);
  assert.equal(phases.length, prior);
});

test("pause retains progress, locks the workspace while running, and permanently revokes auto adoption", async t => {
  const gate = delayedResponse();
  const { host, start, control, until, finish, read, request, phases, root } = await fixture(t,
    { before: async phase => { if (phase === "plan") await gate.promise; } }, true);
  await start({ autoApply: true });
  const running = await until(item => item.usage.requests === 1);
  assert(host.hostLifecycle?.getActivity().reasons.includes("active_delegation"));
  await request("/api/workspace", { path: join(root, "other") }, 409);
  await request("/api/messages", { author: "user", body: "send", mode: "build" }, 409);
  await request("/api/messages", { author: "user", body: "send", mentions: ["bob"] }, 409);
  await start({ requestId: randomUUID() }, 409);
  await control({ ...running, revision: running.revision + 1 }, "pause", 409);
  await control(running, "pause");
  gate.resolve();
  const paused = await finish();
  assert.equal(paused.status, "paused");
  assert.equal(paused.steps.length, 1);
  assert(!JSON.stringify(await request("/api/state?roleId=bob")).includes(paused.candidateId));
  await request("/api/candidates/" + paused.candidateId + "?roleId=bob", undefined, 403);
  await control(paused, "resume");
  assert.equal((await finish()).status, "ready");
  assert.deepEqual(phases, ["plan", "worker", "review"]);
  assert.equal(read(), "old");
});

test("cancel and shutdown prevent late writes and replay, expired pauses release the project", async t => {
  let gate = delayedResponse();
  const { host, start, control, until, finish, read, store, list } = await fixture(t, { before: () => gate.promise });
  await start({ autoApply: true });
  const running = await until(item => item.usage.requests === 1);
  await control(running, "cancel");
  assert.equal((await finish()).status, "cancelled");
  assert.equal((await start({ autoApply: true })).status, "cancelled");
  await start({ requestId: randomUUID(), autoApply: true });
  const second = await until(item => item.usage.requests === 1);
  await control(second, "pause");
  gate.resolve();
  assert.equal((await finish()).status, "paused");
  const paused = readDelegations(store)[0];
  paused.item.createdAt = new Date(0).toISOString();
  saveRecord(store, paused);
  assert.equal((await list())[0].status, "blocked");
  gate = delayedResponse();
  await start({ requestId: randomUUID(), autoApply: true });
  await until(item => item.usage.requests === 1);
  host.delegations!.close();
  gate.resolve();
  assert.equal((await list())[0].status, "blocked");
  assert.equal(read(), "old");
});

test("extra files including ignored directories cannot be previewed or adopted after review", async t => {
  const { start, finish, root, request, owner, read } = await fixture(t);
  await start({ paths: ["fresh.md"] });
  const done = await finish();
  assert.equal(done.status, "ready", done.summary);
  const reviewUrl = "/api/reviews/direct/" + done.id + "?viewerRoleId=owner";
  const review = await request(reviewUrl);
  const location = join(root, ".personal-agent", "workspaces", done.candidateId, "source", ".git");
  mkdirSync(location);
  writeFileSync(join(location, "config"), "PRIVATE_FILE_23");
  await request(reviewUrl, undefined, 409);
  await request("/api/candidates/" + done.candidateId + "/diff", undefined, 409);
  await request("/api/direct-builds/" + done.id + "/apply", { ...owner, confirmed: true, reviewDigest: review.digest }, 409);
  assert(!existsSync(join(root, "fresh.md")));
  assert.equal(read(), "old");
  rmSync(location, { recursive: true, force: true });
  const changed = join(location, "..", "fresh.md");
  unlinkSync(changed);
  linkSync(join(root, "personal.txt"), changed);
  await request(reviewUrl, undefined, 409);
  await request("/api/candidates/" + done.candidateId + "/diff", undefined, 409);
});

test("changing the configured credential during review immediately revokes this automatic adoption", async t => {
  const gate = delayedResponse();
  const { start, until, finish, phases, read, request } = await fixture(t, {
    before: async phase => { if (phase === "review") await gate.promise; },
  });
  await start({ autoApply: true });
  await until(item => item.usage.requests === 3);
  await request("/api/backends/credentials", { backend: "deepseek-api", apiKey: "mock-key-replaced" });
  gate.resolve();
  const blocked = await finish();
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.summary, /模型设置已更改，任务已停止/);
  assert.equal(blocked.directBuildId, undefined);
  assert.deepEqual(phases, ["plan", "worker", "review"]);
  assert.equal(read(), "old");
});
