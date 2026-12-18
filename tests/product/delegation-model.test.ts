import assert from "node:assert/strict";
import { linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DelegationModelContext, DelegationUsage } from "../../packages/contracts/delegation.ts";
import {
  chatDelegation, delegationDigests, implementDelegation, planDelegation, readDelegationFiles,
  reviewDelegation, validateDelegationPaths,
} from "../../packages/execution/delegation-model.ts";
import { createTempTestDir } from "./test-root.ts";

const key = "local-credential-for-mock";
const step = { role: "文案编辑", title: "调整标题", paths: ["index.html"], acceptance: "标题已更新" };
const plan = { steps: [step] };
const patch = { summary: "已更新标题", files: [{ path: "index.html", content: "<h1>新版</h1>" }] };
const verdict = { approved: true, summary: "已对照新旧标题" };
const response = (content: unknown, openai = false) => {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return new Response(JSON.stringify(openai ? {
    status: "completed", model: "gpt-5-mini-2025-08-07", usage: { input_tokens: 44, output_tokens: 21 },
    output: [{ type: "message", content: [{ type: "output_text", text }] }],
  } : {
    choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 44, completion_tokens: 21 },
  }));
};

function fixture(t: TestContext, original = "原始标题", openai = false) {
  const root = createTempTestDir("managed-model-");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const sourcePath = join(root, ".personal-agent", "workspaces", "isolated", "source");
  mkdirSync(sourcePath, { recursive: true });
  for (const dir of [root, sourcePath]) {
    writeFileSync(join(dir, "index.html"), original);
    writeFileSync(join(dir, "other.md"), "UNSELECTED_FILE_SENTINEL");
  }
  const paths = ["index.html", "new.txt"];
  const sent: { url: string; headers: Headers; body: string; redirect?: string }[] = [];
  const replies: unknown[] = [];
  const events: DelegationUsage[] = [];
  const controller = new AbortController();
  const ctx: DelegationModelContext = {
    sourcePath, originals: readDelegationFiles(root, paths), paths, apiKey: key,
    maxSteps: 1, goal: "把原始标题改成新版", candidateId: "isolated", projectId: "mock", roundId: "round",
    steps: [], signal: controller.signal, requestId: "approval",
    usage: { requests: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
    saveUsage: usage => events.push({ ...usage }),
    model: openai ? "gpt-5-mini" : "deepseek-chat", backendId: openai ? "openai-api" : "deepseek-api",
    fetchImpl: async (url, init) => {
      sent.push({ url: String(url), body: String(init?.body), headers: new Headers(init?.headers), redirect: init?.redirect });
      const reply = replies.shift();
      return reply instanceof Response ? reply : response(reply, openai);
    },
  };
  return { root, sourcePath, sent, replies, events, ctx, controller };
}

for (const openai of [true, false]) {
  test((openai ? "OpenAI" : "DeepSeek") + " plans, stages changes only in the copy and separately reviews actual changes", async t => {
    const { ctx, sent, events, root, sourcePath, replies } = fixture(t, undefined, openai);
    replies.push(plan, patch, verdict);
    ctx.steps = await planDelegation(ctx);
    const work = ctx.steps[0];
    work.summary = await implementDelegation(ctx, work);
    const result = await reviewDelegation(ctx);
    assert.deepEqual(result, { ...verdict, reviewed: delegationDigests(sourcePath, ctx.paths) });
    assert.equal(readFileSync(join(root, "index.html"), "utf8"), "原始标题");
    assert.equal(readFileSync(join(sourcePath, "index.html"), "utf8"), patch.files[0].content);
    assert.equal(sent.length, 3);
    for (const call of sent) {
      assert.equal(call.url, openai ? "https://api.openai.com/v1/responses" : "https://api.deepseek.com/chat/completions");
      assert.equal(call.headers.get("authorization"), "Bearer " + key);
      assert.equal(call.redirect, "error");
      const body = JSON.parse(call.body);
      assert.equal(body.tools, undefined);
      assert.equal(openai ? body.store : body.stream, false);
      assert.equal(openai ? body.max_output_tokens : body.max_tokens, 1024);
      assert(!call.body.includes(key));
      assert(!call.body.includes("UNSELECTED_FILE_SENTINEL"));
      assert(!call.body.includes("other.md"));
    }
    assert.match(sent[2].body, /原始标题/);
    assert.match(sent[2].body, /<h1>新版/);
    assert(!sent[2].body.includes(patch.summary));
    assert.equal(events.length, 6);
    assert(events[0].estimatedCostUsd > events[1].estimatedCostUsd);
    assert.equal(ctx.usage.requests, 3);
    assert.equal(ctx.usage.inputTokens, 132);
    assert.equal(ctx.usage.outputTokens, 63);
    await assert.rejects(planDelegation({ ...ctx, originals: readDelegationFiles(root, ctx.paths) }));
    assert.equal(sent.length, 3);
  });
}

test("explicit two-step authority permits four requests, including a new file and negative verdict", async t => {
  const { ctx, sourcePath, replies, sent } = fixture(t);
  ctx.maxSteps = 2;
  ctx.maxRequests = 4;
  replies.push({ steps: [step, { ...step, title: "补写说明", paths: ["new.txt"] }] },
    patch, { files: [{ path: "new.txt", content: "说明" }], summary: "新增说明" },
    { approved: false, summary: "说明不完整" });
  ctx.steps = await planDelegation(ctx);
  for (const work of ctx.steps) work.summary = await implementDelegation(ctx, work);
  assert.equal((await reviewDelegation(ctx)).approved, false);
  assert.equal(readFileSync(join(sourcePath, "new.txt"), "utf8"), "说明");
  assert.equal(sent.length, 4);
});

test("large sources permit only a unique literal edit inside the excerpt and keep all omitted bytes", async t => {
  const original = "a".repeat(16000) + "OLD_BANNER" + "b".repeat(16000);
  const { ctx, sourcePath, replies, sent } = fixture(t, original);
  ctx.goal = "将 OLD_BANNER 改成 NEW_BANNER";
  ctx.steps = [step];
  replies.push(patch, { summary: "覆盖", files: [{ path: "index.html", oldText: "aaaa", newText: "xx" }] },
    { summary: "改了", files: [{ path: "index.html", oldText: "OLD_BANNER", newText: "NEW_BANNER" }] });
  await assert.rejects(implementDelegation(ctx, step), /唯一匹配/);
  await assert.rejects(implementDelegation(ctx, step), /唯一匹配/);
  assert.equal(readFileSync(join(sourcePath, "index.html"), "utf8"), original);
  await implementDelegation(ctx, step);
  assert.equal(readFileSync(join(sourcePath, "index.html"), "utf8"), original.replace("OLD_BANNER", "NEW_BANNER"));
  assert(sent.every(call => call.body.includes("excerpt") && Buffer.byteLength(call.body) <= 4096));
});

test("sensitive files, aliases, links and excessive or binary content are rejected before dispatch", t => {
  const { root } = fixture(t);
  assert.deepEqual(validateDelegationPaths(root, ["index.html", "new.txt"]), ["index.html"]);
  for (const name of ["../a.md", "a\\b.ts", "a.ts:ads", "/a.ts", ".env", ".git/config.txt", "package.json",
    "Startup/run.js", "workflows/run.yml", "credentials.json", "service-account.json", "vite.config.ts",
    "id_rsa.txt", "secret.txt", "nul.txt", "config.json", "a.sh", "x./a.ts"]) {
    assert.throws(() => readDelegationFiles(root, [name]), name);
  }
  for (const content of ["a".repeat(32769), "\0binary", 'apiKey = "private-string"', Buffer.from([0xff, 0xfe])]) {
    writeFileSync(join(root, "invalid.md"), content);
    assert.throws(() => readDelegationFiles(root, ["invalid.md"]));
  }
  linkSync(join(root, "index.html"), join(root, "linked.md"));
  assert.throws(() => readDelegationFiles(root, ["linked.md"]));
  symlinkSync(root, join(root, "link"), "junction");
  assert.throws(() => readDelegationFiles(root, ["link/other.md"]));
  assert.throws(() => readDelegationFiles(root, ["a.md", "A.md"]));
});

test("refuses extra actions, duplicate JSON keys, unsolicited paths and unsafe worker writes", async t => {
  const { ctx, replies, sourcePath } = fixture(t);
  replies.push({ ...plan, command: "bad" }, '{"steps":[],"steps":[]}', { steps: [{ ...step, paths: ["other.md"] }] });
  for (let i = 0; i < 3; i++) await assert.rejects(planDelegation(ctx));
  const other = fixture(t);
  other.ctx.steps = [step];
  other.replies.push({ ...patch, files: [{ path: "new.txt", content: "unauthorized" }] },
    { ...patch, files: [{ path: "index.html", content: key }] }, { ...patch, command: "bad" });
  for (let i = 0; i < 3; i++) await assert.rejects(implementDelegation(other.ctx, step));
  for (const dir of [sourcePath, other.sourcePath]) assert.equal(readFileSync(join(dir, "index.html"), "utf8"), "原始标题");
});

test("changes to source or candidate during independent review block approval", async t => {
  for (const tamperOriginal of [true, false]) {
    const { ctx, root, sourcePath } = fixture(t);
    ctx.steps = [{ ...step, summary: "声称已完成" }];
    writeFileSync(join(sourcePath, "index.html"), "修改后");
    ctx.fetchImpl = async () => {
      writeFileSync(join(tamperOriginal ? root : sourcePath, "index.html"), "外部变更");
      return response(verdict);
    };
    await assert.rejects(reviewDelegation(ctx), /已变动/);
  }
});

test("a local chat can suggest user-named files without inspecting them, executing or following redirects", async t => {
  const { ctx, sourcePath } = fixture(t);
  let calls = 0, auth: string | undefined, sent = "";
  const server = createServer((req, res) => {
    calls++;
    auth = req.headers.authorization;
    req.on("data", chunk => { sent += String(chunk); });
    req.on("end", async () => {
      if (calls === 1) {
        res.end(await response({ reply: "建议改标题", goal: "更新标题", paths: ["index.html", "other.md"] }).text());
      } else {
        res.writeHead(307, { location: "/other" }).end();
      }
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); });
  const address = server.address();
  assert(address && typeof address === "object");
  ctx.baseUrl = "http://127.0.0.1:" + address.port;
  ctx.fetchImpl = undefined;
  ctx.maxRequests = 1;
  const ask = () => chatDelegation(ctx, [{ role: "user", content: "请调整 index.html 的标题" }]);
  assert.deepEqual(await ask(), { reply: "建议改标题", goal: "更新标题", paths: ["index.html"] });
  assert.equal(auth, "Bearer " + key);
  assert(!sent.includes("原始标题") && !sent.includes(key));
  await assert.rejects(ask(), /次数/);
  ctx.usage = { inputTokens: 0, outputTokens: 0, requests: 0, estimatedCostUsd: 0 };
  await assert.rejects(ask());
  assert.equal(calls, 2);
  assert.equal(readFileSync(join(sourcePath, "index.html"), "utf8"), "原始标题");
});

test("credentials, origin, budget, payload and usage persistence fail closed prior to network access", async t => {
  const { ctx, sent } = fixture(t);
  for (const overrides of [
    { apiKey: "" }, { baseUrl: "https://external.invalid" }, { baseUrl: "http://user:pw@localhost:8080" },
    { baseUrl: "http://127.0.0.1?key=secret" }, { model: "unpriced" }, { maxRequests: 0 },
    { maxInputTokens: 32 }, { maxCostUsd: 0.0001 }, { goal: "my key is " + key },
    { saveUsage: () => { throw new Error("disk failure"); } },
  ]) await assert.rejects(planDelegation({ ...ctx, ...overrides }));
  assert.equal(sent.length, 0);
  assert.equal(ctx.usage.requests, 0);
});

test("a cancellation stops even a non-cooperative provider and retains one worst-case reservation", async t => {
  const { ctx, controller } = fixture(t);
  ctx.fetchImpl = () => new Promise(() => {});
  const call = planDelegation(ctx);
  controller.abort();
  await assert.rejects(call, /取消/);
  assert.equal(ctx.usage.requests, 1);
  assert(ctx.usage.estimatedCostUsd > 0);
  await assert.rejects(planDelegation(ctx), /取消/);
  assert.equal(ctx.usage.requests, 1);
});

test("truncation, refusal, tool calls and oversized responses stop before writes or key disclosure", async t => {
  const { ctx, replies, sourcePath } = fixture(t, undefined, true);
  const message = { type: "message", content: JSON.stringify(patch) };
  ctx.steps = [step];
  replies.push(new Response(JSON.stringify({ status: "incomplete", output: [message] })),
    new Response(JSON.stringify({ output: [message, { type: "function_call", name: key }] })),
    new Response("x".repeat(65537)));
  for (let i = 0; i < 3; i++) await assert.rejects(implementDelegation(ctx, step), err =>
    err instanceof Error && !err.message.includes(key));
  assert.equal(readFileSync(join(sourcePath, "index.html"), "utf8"), "原始标题");
});
